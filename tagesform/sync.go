package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/mail"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

var streams = []string{"workouts", "sleep", "recovery", "activity"}

const (
	firstDays   = 365 // Erstabruf
	deepDays    = 45  // täglich: fängt verspätet übertragene Uhrdaten auf
	overlapDays = 4
	day         = 24 * time.Hour
)

func (a *app) userDir(uid int64) string { return filepath.Join(a.data, "users", fmt.Sprint(uid)) }

func (a *app) suuntool(ctx context.Context, uid int64, session string, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, a.tool, args...)
	// Eigene, minimale Umgebung je Person: keine gemeinsame Sitzung möglich.
	c.Env = []string{"HOME=" + a.userDir(uid), "XDG_CONFIG_HOME=" + a.userDir(uid), "SUUNTOOL_SESSION_FILE=" + session,
		"NO_COLOR=1", "TZ=" + a.loc.String(), "PATH=/usr/local/bin:/usr/bin:/bin"}
	c.WaitDelay = 5 * time.Second
	return c
}

var (
	errAuth = errors.New("Suunto-Anmeldung abgelaufen – bitte in den Einstellungen neu verbinden")
	errNet  = errors.New("Suunto nicht erreichbar (Netzwerk)")
)

// Fehlertexte von suuntool werden nicht weitergereicht (können E-Mail enthalten).
func toolErr(err error) error {
	if err == nil {
		return nil
	}
	var x *exec.ExitError
	if errors.As(err, &x) {
		switch x.ExitCode() {
		case 3:
			return errNet
		case 4:
			return errAuth
		case 5:
			return errors.New("Suunto meldet einen Serverfehler oder ein Abruflimit")
		case 7:
			return errors.New("Suunto verweigert den Zugriff")
		}
		return fmt.Errorf("suuntool-Fehler (Code %d)", x.ExitCode())
	}
	return errors.New("suuntool konnte nicht gestartet werden")
}

// connect meldet bei Suunto an. Das Passwort geht nur über stdin und wird nie gespeichert.
func (a *app) connect(uid int64, email, pw string) error {
	if ad, err := mail.ParseAddress(email); err != nil || ad.Address != email || strings.HasPrefix(email, "-") {
		return errors.New("ungültige E-Mail-Adresse")
	}
	if pw == "" || strings.ContainsAny(pw, "\r\n") {
		return errors.New("ungültiges Passwort")
	}
	a.syncMu.Lock()
	defer a.syncMu.Unlock()
	if err := os.MkdirAll(a.userDir(uid), 0o700); err != nil {
		return err
	}
	tmp := filepath.Join(a.userDir(uid), "session.neu.json")
	defer os.Remove(tmp)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	c := a.suuntool(ctx, uid, tmp, "login", "--email", email, "--password-stdin", "--quiet")
	c.Stdin = strings.NewReader(pw + "\n")
	if err := toolErr(c.Run()); err != nil { // stdout enthält den Sitzungsschlüssel → verworfen
		if errors.Is(err, errAuth) {
			return errors.New("E-Mail oder Passwort stimmt nicht")
		}
		return err
	}
	b, err := os.ReadFile(tmp)
	if err != nil {
		return err
	}
	var s struct {
		Username string `json:"username"`
	}
	if json.Unmarshal(b, &s) != nil || s.Username == "" {
		return errors.New("unerwartete Antwort von Suunto")
	}
	var prev string
	_ = a.db.QueryRow(`SELECT suunto_user FROM users WHERE id=?`, uid).Scan(&prev)
	if prev != "" && prev != s.Username {
		return errors.New("Dies ist ein anderes Suunto-Konto. Damit sich Daten nicht mischen, bitte zuerst die vorhandenen Daten löschen")
	}
	if err = os.Rename(tmp, a.sessionFile(uid)); err != nil {
		return err
	}
	if _, err = a.db.Exec(`UPDATE users SET suunto_user=?,connected=1 WHERE id=?`, s.Username, uid); err != nil {
		return err
	}
	_, err = a.db.Exec(`UPDATE sync_state SET fails=0,error='',last_try=0 WHERE user_id=?`, uid)
	return err
}

func (a *app) sessionFile(uid int64) string { return filepath.Join(a.userDir(uid), "session.json") }

func (a *app) disconnect(uid int64, wipe bool) error {
	a.syncMu.Lock()
	defer a.syncMu.Unlock()
	if _, err := os.Stat(a.sessionFile(uid)); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		_ = a.suuntool(ctx, uid, a.sessionFile(uid), "logout", "--quiet").Run()
		cancel()
		_ = os.Remove(a.sessionFile(uid))
	}
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`UPDATE users SET connected=0 WHERE id=?`, uid); err != nil {
		return err
	}
	if wipe {
		for _, q := range []string{`DELETE FROM records WHERE user_id=?`, `DELETE FROM sync_state WHERE user_id=?`, `DELETE FROM checkins WHERE user_id=?`, `DELETE FROM reps WHERE user_id=?`, `UPDATE users SET suunto_user='' WHERE id=?`} {
			if _, err = tx.Exec(q, uid); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

type streamState struct {
	Stream                           string
	LastTry, LastOK, LastDeep, Fails int64
	BadLines                         int64
	Error                            string
}

func (a *app) state(uid int64, stream string) (s streamState) {
	s.Stream = stream
	_ = a.db.QueryRow(`SELECT last_try,last_ok,last_deep,fails,bad_lines,error FROM sync_state WHERE user_id=? AND stream=?`, uid, stream).
		Scan(&s.LastTry, &s.LastOK, &s.LastDeep, &s.Fails, &s.BadLines, &s.Error)
	return
}

// wait ist der Mindestabstand bis zum nächsten Versuch (mit Backoff bei Fehlern).
func (s streamState) wait() time.Duration {
	w := time.Hour
	for i := int64(0); i < s.Fails && w < day; i++ {
		w *= 2
	}
	return min(w, day)
}

func sinceArg(s streamState, now time.Time) (arg string, deep bool) {
	days := firstDays
	if s.LastOK > 0 {
		days = int(now.Sub(time.Unix(s.LastOK, 0))/day) + overlapDays
		if now.Sub(time.Unix(s.LastDeep, 0)) > day {
			deep = true
			days = max(days, deepDays)
		}
		days = min(days, firstDays)
	} else {
		deep = true
	}
	return now.AddDate(0, 0, -days).Format("2006-01-02"), deep
}

// Ab hier gilt der Abruf als gestört: so lange ohne Erfolg und mindestens so
// viele Fehlversuche in Folge. Einzelne Aussetzer lösen keinen Alarm aus.
const (
	alarmAfter = 24 * time.Hour
	alarmFails = 3
)

type syncAlarm struct {
	LastOK int64  `json:"last_ok"` // letzter Erfolg des am längsten gestörten Bereichs, 0 = nie
	Cause  string `json:"cause"`   // netz | suunto
	Text   string `json:"text"`
}

// alarm meldet, wenn der Abruf seit längerem fehlschlägt. Abgelaufene Anmeldungen
// trennen die Verbindung und werden dort angezeigt, nicht hier.
func (a *app) alarm(uid int64, now time.Time) *syncAlarm {
	var conn bool
	if a.db.QueryRow(`SELECT connected FROM users WHERE id=?`, uid).Scan(&conn) != nil || !conn {
		return nil
	}
	var worst *streamState
	netOnly := true
	for _, stream := range streams {
		st := a.state(uid, stream)
		if st.Fails < alarmFails || st.LastOK > 0 && now.Sub(time.Unix(st.LastOK, 0)) < alarmAfter {
			continue
		}
		netOnly = netOnly && st.Error == errNet.Error()
		if worst == nil || st.LastOK < worst.LastOK {
			worst = &st
		}
	}
	if worst == nil {
		return nil
	}
	since := "Noch kein Abruf von Suunto hat geklappt"
	if worst.LastOK > 0 {
		h := int(now.Sub(time.Unix(worst.LastOK, 0)).Hours())
		if h < 48 {
			since = fmt.Sprintf("Seit %d Stunden kommen keine neuen Daten von Suunto", h)
		} else {
			since = fmt.Sprintf("Seit %d Tagen kommen keine neuen Daten von Suunto", h/24)
		}
	}
	if netOnly {
		return &syncAlarm{worst.LastOK, "netz", since + ": Der Umbrel erreicht Suunto nicht. Prüfe, ob der Umbrel mit dem Internet verbunden ist. Sobald es wieder klappt, holt Tagesform die fehlenden Tage nach."}
	}
	return &syncAlarm{worst.LastOK, "suunto", since + " (" + worst.Error + "). Wahrscheinlich hat Suunto etwas geändert, und der inoffizielle Zugang funktioniert nicht mehr. In der Suunto-App sind deine Daten weiter vorhanden. Schau im Umbrel App Store nach einem Update für Tagesform."}
}

func (a *app) syncUser(uid int64, force bool) {
	a.syncMu.Lock()
	defer a.syncMu.Unlock()
	var conn bool
	if a.db.QueryRow(`SELECT connected FROM users WHERE id=?`, uid).Scan(&conn) != nil || !conn {
		return
	}
	for _, stream := range streams {
		st := a.state(uid, stream)
		now := time.Now()
		w := st.wait()
		if force {
			w = 5 * time.Minute
		}
		if now.Sub(time.Unix(st.LastTry, 0)) < w {
			continue
		}
		err := a.syncStream(uid, st, now)
		if errors.Is(err, errAuth) {
			_, _ = a.db.Exec(`UPDATE users SET connected=0 WHERE id=?`, uid)
			return
		}
		time.Sleep(2 * time.Second) // Suunto schonen
	}
}

func (a *app) syncStream(uid int64, st streamState, now time.Time) error {
	since, deep := sinceArg(st, now)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	args := []string{"wellness", st.Stream, "--since", since, "--quiet", "--timeout", "2m"}
	if st.Stream == "workouts" {
		args = []string{"workouts", "list", "--stream", "--since", since, "--quiet", "--timeout", "2m"}
	}
	c := a.suuntool(ctx, uid, a.sessionFile(uid), args...)
	var errBuf bytes.Buffer
	c.Stderr = &errBuf
	out, err := c.StdoutPipe()
	var n, bad int
	if err == nil {
		if err = c.Start(); err != nil {
			err = toolErr(err)
		} else {
			n, bad, err = ingest(a.db, uid, st.Stream, out, func() error { return toolErr(c.Wait()) })
		}
	}
	if err != nil {
		log.Printf("sync user=%d %s: %v", uid, st.Stream, err)
		_, _ = a.db.Exec(`INSERT INTO sync_state(user_id,stream,last_try,fails,error,bad_lines) VALUES(?,?,?,1,?,?)
		 ON CONFLICT DO UPDATE SET last_try=excluded.last_try,fails=fails+1,error=excluded.error,bad_lines=excluded.bad_lines`, uid, st.Stream, now.Unix(), err.Error(), bad)
		return err
	}
	ld := st.LastDeep
	if deep {
		ld = now.Unix()
	}
	log.Printf("sync user=%d %s: %d Datensätze, %d unlesbar", uid, st.Stream, n, bad)
	_, err = a.db.Exec(`INSERT INTO sync_state(user_id,stream,last_try,last_ok,last_deep,bad_lines) VALUES(?,?,?,?,?,?)
	 ON CONFLICT DO UPDATE SET last_try=excluded.last_try,last_ok=excluded.last_ok,last_deep=excluded.last_deep,fails=0,error='',bad_lines=excluded.bad_lines`,
		uid, st.Stream, now.Unix(), now.Unix(), ld, bad)
	return err
}

func (a *app) syncLoop() {
	for {
		rows, err := a.db.Query(`SELECT id FROM users WHERE connected=1`)
		var ids []int64
		if err == nil {
			for rows.Next() {
				var id int64
				_ = rows.Scan(&id)
				ids = append(ids, id)
			}
			rows.Close()
		}
		for _, id := range ids {
			a.syncUser(id, false)
		}
		_, _ = a.db.Exec(`DELETE FROM sessions WHERE expires<?`, time.Now().Unix())
		_, _ = a.db.Exec(`DELETE FROM invites WHERE expires<?`, time.Now().Unix())
		time.Sleep(time.Minute)
	}
}
