package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
)

func reply(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, code int, msg string) {
	reply(w, code, map[string]string{"error": msg})
}

func body(w http.ResponseWriter, r *http.Request, v any) bool {
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(v) != nil {
		fail(w, 400, "ungültige Anfrage")
		return false
	}
	return true
}

func (a *app) routes() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		if a.db.Ping() != nil {
			w.WriteHeader(500)
		}
	})
	m.HandleFunc("/mcp", a.mcp)
	m.HandleFunc("GET /api/status", a.status)
	m.HandleFunc("POST /api/setup", a.setup)
	m.HandleFunc("POST /api/login", a.login)
	m.HandleFunc("POST /api/invite/accept", a.acceptInvite)
	auth := func(p string, h func(http.ResponseWriter, *http.Request, *user)) {
		m.HandleFunc(p, func(w http.ResponseWriter, r *http.Request) {
			u := a.current(r)
			if u == nil {
				fail(w, 401, "nicht angemeldet")
				return
			}
			h(w, r, u)
		})
	}
	auth("POST /api/logout", func(w http.ResponseWriter, r *http.Request, _ *user) {
		c, _ := r.Cookie("tagesform")
		_, _ = a.db.Exec(`DELETE FROM sessions WHERE hash=?`, hashToken(c.Value))
		http.SetCookie(w, &http.Cookie{Name: "tagesform", Path: "/", MaxAge: -1})
		reply(w, 200, 1)
	})
	auth("GET /api/report", a.report)
	auth("GET /api/advice", func(w http.ResponseWriter, r *http.Request, u *user) {
		v, err := a.advice(u.ID)
		if err != nil {
			fail(w, 500, "Auswertung fehlgeschlagen")
			return
		}
		reply(w, 200, v)
	})
	auth("POST /api/checkin", a.checkin)
	auth("POST /api/reps", a.addReps)
	auth("POST /api/profile", a.profile)
	auth("POST /api/suunto/connect", a.apiConnect)
	auth("POST /api/suunto/disconnect", a.apiDisconnect)
	auth("POST /api/sync", func(w http.ResponseWriter, r *http.Request, u *user) {
		if !u.Connected {
			fail(w, 409, "Suunto ist nicht verbunden")
			return
		}
		go a.syncUser(u.ID, true)
		reply(w, 202, 1)
	})
	auth("GET /api/tokens", a.listTokens)
	auth("POST /api/tokens", a.addToken)
	auth("DELETE /api/tokens/{id}", func(w http.ResponseWriter, r *http.Request, u *user) {
		_, _ = a.db.Exec(`DELETE FROM mcp_tokens WHERE id=? AND user_id=?`, r.PathValue("id"), u.ID)
		reply(w, 200, 1)
	})
	auth("POST /api/goal", func(w http.ResponseWriter, r *http.Request, u *user) {
		var c struct{ Minutes int }
		if !body(w, r, &c) {
			return
		}
		if c.Minutes < 300 || c.Minutes > 720 {
			fail(w, 400, "Schlafziel: 5 bis 12 Stunden")
			return
		}
		if _, err := a.db.Exec(`UPDATE users SET sleep_goal=? WHERE id=?`, c.Minutes, u.ID); err != nil {
			fail(w, 500, "Datenbankfehler")
			return
		}
		reply(w, 200, 1)
	})
	auth("POST /api/wake", func(w http.ResponseWriter, r *http.Request, u *user) {
		var c struct{ Minutes int }
		if !body(w, r, &c) {
			return
		}
		if c.Minutes != -1 && (c.Minutes < 3*60 || c.Minutes > 10*60 || c.Minutes%15 != 0) {
			fail(w, 400, "Aufstehzeit: 3 bis 10 Uhr in Viertelstunden")
			return
		}
		if _, err := a.db.Exec(`UPDATE users SET wake_goal=? WHERE id=?`, c.Minutes, u.ID); err != nil {
			fail(w, 500, "Datenbankfehler")
			return
		}
		reply(w, 200, 1)
	})
	auth("POST /api/password", a.changePassword)
	auth("POST /api/account/delete", a.deleteAccount)
	auth("GET /api/users", a.listUsers)
	auth("POST /api/invites", a.addInvite)
	m.Handle("/", a.static())
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		// Schreibende API nur aus der eigenen Oberfläche (CSRF).
		if strings.HasPrefix(r.URL.Path, "/api/") && r.Method != "GET" && r.Header.Get("X-Tagesform") != "1" {
			fail(w, 403, "Anfrage abgelehnt")
			return
		}
		m.ServeHTTP(w, r)
	})
}

func (a *app) userCount() (n int, err error) {
	err = a.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n)
	return
}

type streamInfo struct {
	Stream string `json:"stream"`
	LastOK int64  `json:"last_ok"`
	Error  string `json:"error"`
	Bad    int64  `json:"bad_lines"`
}

func (a *app) syncInfo(uid int64) []streamInfo {
	out := []streamInfo{}
	for _, s := range streams {
		st := a.state(uid, s)
		out = append(out, streamInfo{s, st.LastOK, st.Error, st.BadLines})
	}
	return out
}

func (a *app) status(w http.ResponseWriter, r *http.Request) {
	n, err := a.userCount()
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	out := map[string]any{"setup": n == 0, "version": version}
	if u := a.current(r); u != nil {
		out["user"] = map[string]any{"name": u.Name, "admin": u.Admin, "connected": u.Connected, "had_connection": u.SuuntoUser != "", "sleep_goal": u.SleepGoal, "group": u.Group, "train_days": u.TrainDays, "wake_goal": u.WakeGoal}
		out["sync"] = a.syncInfo(u.ID)
		out["alarm"] = a.alarm(u.ID, a.now())
	}
	reply(w, 200, out)
}

type creds struct{ Name, Password, Code, Email string }

func (a *app) setup(w http.ResponseWriter, r *http.Request) {
	var c creds
	if !body(w, r, &c) {
		return
	}
	if a.lim.blocked("setup") {
		fail(w, 429, "Zu viele Versuche, bitte 15 Minuten warten")
		return
	}
	if !sameSecret(c.Code, a.setupCode) {
		a.lim.fail("setup")
		fail(w, 403, "Einrichtungscode stimmt nicht")
		return
	}
	if !nameRe.MatchString(c.Name) {
		fail(w, 400, "Name: 2–32 Buchstaben oder Ziffern")
		return
	}
	h, err := hashPW(c.Password)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	// Atomar: nur wenn noch kein Konto existiert.
	res, err := a.db.Exec(`INSERT INTO users(name,pw,admin,created) SELECT ?,?,1,? WHERE NOT EXISTS(SELECT 1 FROM users)`, c.Name, h, time.Now().Unix())
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		fail(w, 409, "Bereits eingerichtet")
		return
	}
	id, _ := res.LastInsertId()
	a.loggedIn(w, r, id)
}

func (a *app) loggedIn(w http.ResponseWriter, r *http.Request, id int64) {
	if a.startSession(w, r, id) != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	reply(w, 200, 1)
}

var dummyHash, _ = bcrypt.GenerateFromPassword([]byte("dummy-passwort"), 12)

func (a *app) login(w http.ResponseWriter, r *http.Request) {
	var c creds
	if !body(w, r, &c) {
		return
	}
	k := "login:" + strings.ToLower(c.Name)
	if a.lim.blocked(k) {
		fail(w, 429, "Zu viele Versuche, bitte 15 Minuten warten")
		return
	}
	var id int64
	h := string(dummyHash)
	_ = a.db.QueryRow(`SELECT id,pw FROM users WHERE name=?`, c.Name).Scan(&id, &h)
	if bcrypt.CompareHashAndPassword([]byte(h), []byte(c.Password)) != nil || id == 0 {
		a.lim.fail(k)
		fail(w, 401, "Name oder Passwort stimmt nicht")
		return
	}
	a.loggedIn(w, r, id)
}

func (a *app) acceptInvite(w http.ResponseWriter, r *http.Request) {
	var c creds
	if !body(w, r, &c) {
		return
	}
	h, err := hashPW(c.Password)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	defer tx.Rollback()
	var reset *int64
	if tx.QueryRow(`DELETE FROM invites WHERE hash=? AND expires>? RETURNING reset_user`, hashToken(c.Code), time.Now().Unix()).Scan(&reset) != nil {
		fail(w, 403, "Link ungültig, abgelaufen oder schon benutzt")
		return
	}
	var id int64
	if reset != nil {
		id = *reset
		_, err = tx.Exec(`UPDATE users SET pw=? WHERE id=?`, h, id)
		if err == nil {
			_, err = tx.Exec(`DELETE FROM sessions WHERE user_id=?`, id)
		}
	} else {
		if !nameRe.MatchString(c.Name) {
			fail(w, 400, "Name: 2–32 Buchstaben oder Ziffern")
			return
		}
		res, e := tx.Exec(`INSERT INTO users(name,pw,created) VALUES(?,?,?)`, c.Name, h, time.Now().Unix())
		if e != nil {
			fail(w, 409, "Dieser Name ist schon vergeben")
			return
		}
		id, err = res.LastInsertId()
	}
	if err != nil || tx.Commit() != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	a.loggedIn(w, r, id)
}

func (a *app) report(w http.ResponseWriter, r *http.Request, u *user) {
	d, _ := strconv.Atoi(r.URL.Query().Get("days"))
	if d != 14 && d != 30 && d != 90 && d != 180 {
		d = 30
	}
	rep, err := buildReport(a.db, u.ID, d, a.now(), a.loc)
	if err != nil {
		fail(w, 500, "Auswertung fehlgeschlagen")
		return
	}
	reply(w, 200, rep)
}

func (a *app) apiConnect(w http.ResponseWriter, r *http.Request, u *user) {
	var c creds
	if !body(w, r, &c) {
		return
	}
	k := "suunto:" + strconv.FormatInt(u.ID, 10)
	if a.lim.blocked(k) {
		fail(w, 429, "Zu viele Versuche, bitte 15 Minuten warten")
		return
	}
	if err := a.connect(u.ID, strings.TrimSpace(c.Email), c.Password); err != nil {
		a.lim.fail(k)
		fail(w, 400, err.Error())
		return
	}
	go a.syncUser(u.ID, true)
	reply(w, 200, 1)
}

func (a *app) apiDisconnect(w http.ResponseWriter, r *http.Request, u *user) {
	var c struct {
		Wipe     bool
		Password string
	}
	if !body(w, r, &c) {
		return
	}
	if c.Wipe && !a.confirm(w, u, c.Password) {
		return
	}
	if a.disconnect(u.ID, c.Wipe) != nil {
		fail(w, 500, "Trennen fehlgeschlagen")
		return
	}
	reply(w, 200, 1)
}

func (a *app) confirm(w http.ResponseWriter, u *user, pw string) bool {
	k := "login:" + strings.ToLower(u.Name)
	if a.lim.blocked(k) {
		fail(w, 429, "Zu viele Versuche, bitte 15 Minuten warten")
		return false
	}
	if !a.checkPW(u.ID, pw) {
		a.lim.fail(k)
		fail(w, 403, "Passwort stimmt nicht")
		return false
	}
	return true
}

func (a *app) changePassword(w http.ResponseWriter, r *http.Request, u *user) {
	var c struct{ Old, New string }
	if !body(w, r, &c) || !a.confirm(w, u, c.Old) {
		return
	}
	h, err := hashPW(c.New)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	_, e1 := a.db.Exec(`UPDATE users SET pw=? WHERE id=?`, h, u.ID)
	_, e2 := a.db.Exec(`DELETE FROM sessions WHERE user_id=?`, u.ID)
	if errors.Join(e1, e2) != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	a.loggedIn(w, r, u.ID)
}

func (a *app) deleteAccount(w http.ResponseWriter, r *http.Request, u *user) {
	var c creds
	if !body(w, r, &c) || !a.confirm(w, u, c.Password) {
		return
	}
	if u.Admin {
		var others int
		_ = a.db.QueryRow(`SELECT COUNT(*) FROM users WHERE id<>?`, u.ID).Scan(&others)
		if others > 0 {
			fail(w, 409, "Das Verwalterkonto kann erst gelöscht werden, wenn keine weiteren Konten bestehen")
			return
		}
	}
	if a.disconnect(u.ID, true) != nil {
		fail(w, 500, "Löschen fehlgeschlagen")
		return
	}
	if _, err := a.db.Exec(`DELETE FROM users WHERE id=?`, u.ID); err != nil {
		fail(w, 500, "Löschen fehlgeschlagen")
		return
	}
	_ = os.RemoveAll(a.userDir(u.ID))
	reply(w, 200, 1)
}

func (a *app) listTokens(w http.ResponseWriter, _ *http.Request, u *user) {
	type tok struct {
		ID       int64  `json:"id"`
		Label    string `json:"label"`
		LastUsed int64  `json:"last_used"`
	}
	out := []tok{}
	rows, err := a.db.Query(`SELECT id,label,last_used FROM mcp_tokens WHERE user_id=?`, u.ID)
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	defer rows.Close()
	for rows.Next() {
		var t tok
		_ = rows.Scan(&t.ID, &t.Label, &t.LastUsed)
		out = append(out, t)
	}
	reply(w, 200, out)
}

func (a *app) addToken(w http.ResponseWriter, r *http.Request, u *user) {
	var c struct{ Label string }
	if !body(w, r, &c) {
		return
	}
	if c.Label = strings.TrimSpace(c.Label); c.Label == "" || len(c.Label) > 40 {
		c.Label = "Lumo"
	}
	plain, h := newToken()
	if _, err := a.db.Exec(`INSERT INTO mcp_tokens(hash,user_id,label,created) VALUES(?,?,?,?)`, h, u.ID, c.Label, time.Now().Unix()); err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	reply(w, 200, map[string]string{"token": plain})
}

func (a *app) listUsers(w http.ResponseWriter, _ *http.Request, u *user) {
	if !u.Admin {
		fail(w, 403, "nur für die Verwaltung")
		return
	}
	// Nur Namen – keine Gesundheitsdaten anderer Personen.
	type row struct {
		ID    int64  `json:"id"`
		Name  string `json:"name"`
		Self  bool   `json:"self"`
		Group string `json:"group"`
	}
	out := []row{}
	rows, err := a.db.Query(`SELECT id,name,age_group FROM users ORDER BY id`)
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	defer rows.Close()
	for rows.Next() {
		var x row
		_ = rows.Scan(&x.ID, &x.Name, &x.Group)
		x.Self = x.ID == u.ID
		out = append(out, x)
	}
	reply(w, 200, out)
}

func (a *app) addInvite(w http.ResponseWriter, r *http.Request, u *user) {
	if !u.Admin {
		fail(w, 403, "nur für die Verwaltung")
		return
	}
	var c struct {
		Reset *int64
	}
	if !body(w, r, &c) {
		return
	}
	plain, h := newToken()
	if _, err := a.db.Exec(`INSERT INTO invites VALUES(?,?,?)`, h, c.Reset, time.Now().Add(7*day).Unix()); err != nil {
		fail(w, 400, "Link konnte nicht erstellt werden")
		return
	}
	reply(w, 200, map[string]string{"code": plain})
}

// checkin speichert das heutige Befinden; leer nimmt die Angabe zurück.
func (a *app) checkin(w http.ResponseWriter, r *http.Request, u *user) {
	var c struct{ Feel string }
	if !body(w, r, &c) {
		return
	}
	d := a.now().In(a.loc).Format(iso)
	var err error
	if c.Feel == "" {
		_, err = a.db.Exec(`DELETE FROM checkins WHERE user_id=? AND date=?`, u.ID, d)
	} else if feels[c.Feel] {
		_, err = a.db.Exec(`INSERT INTO checkins VALUES(?,?,?) ON CONFLICT DO UPDATE SET feel=excluded.feel`, u.ID, d, c.Feel)
	} else {
		fail(w, 400, "unbekannte Angabe")
		return
	}
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	reply(w, 200, 1)
}

// profile setzt Altersgruppe und Wochenziel. Wer als jugendlich eingestuft ist,
// kann das nicht selbst ändern; die Verwaltung darf es für alle.
func (a *app) profile(w http.ResponseWriter, r *http.Request, u *user) {
	var c struct {
		ID        int64
		Group     string
		TrainDays int
	}
	if !body(w, r, &c) {
		return
	}
	id := u.ID
	if c.ID != 0 && c.ID != u.ID {
		if !u.Admin {
			fail(w, 403, "nur für die Verwaltung")
			return
		}
		id = c.ID
	}
	var err error
	switch {
	case c.Group == "erwachsen" || c.Group == "jugend":
		if c.Group == "erwachsen" && u.Group == "jugend" && !u.Admin {
			fail(w, 403, "Das kann nur das Verwalterkonto ändern")
			return
		}
		_, err = a.db.Exec(`UPDATE users SET age_group=?1, sleep_goal=CASE WHEN ?1='jugend' AND sleep_goal=480 THEN 540 ELSE sleep_goal END WHERE id=?2`, c.Group, id)
	case c.TrainDays >= 2 && c.TrainDays <= 4:
		_, err = a.db.Exec(`UPDATE users SET train_days=? WHERE id=?`, c.TrainDays, id)
	default:
		fail(w, 400, "ungültige Angabe")
		return
	}
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	reply(w, 200, 1)
}
