package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const fakeTool = `#!/bin/sh
case "$1" in
login) read pw; [ "$pw" = richtig ] || exit 4; printf '{"sessionkey":"x","username":"%s"}' "$3" > "$SUUNTOOL_SESSION_FILE"; echo '{"sessionkey":"GEHEIM"}';;
logout) exit 0;;
workouts) echo "{\"key\":\"w1\",\"activityId\":1,\"startTime\":1796200084000,\"totalTime\":1200,\"polyline\":\"GEO\"}";;
wellness) [ -f "$HOME/kaputt" ] && { echo '{"timestamp":"2026-12-02T10:00:00+01:00","entryData":{}}'; exit 5; }
 [ -f "$HOME/abgelaufen" ] && exit 4
 [ "$2" = activity ] && echo '{"timestamp":"2026-12-03T10:00:00.000+01:00","entryData":{"hr":1.2,"stepCount":10}}'; exit 0;;
esac
`

func testApp(t *testing.T) *app {
	t.Helper()
	d := t.TempDir()
	tool := filepath.Join(d, "suuntool")
	if err := os.WriteFile(tool, []byte(fakeTool), 0o700); err != nil {
		t.Fatal(err)
	}
	a, err := newApp(filepath.Join(d, "data"), tool, "einrichtungscode", "Europe/Berlin")
	if err != nil {
		t.Fatal(err)
	}
	a.now = func() time.Time { return time.Date(2026, 12, 3, 12, 0, 0, 0, a.loc) }
	t.Cleanup(func() { a.db.Close() })
	return a
}

type client struct {
	t *testing.T
	h http.Handler
	c []*http.Cookie
}

func (c *client) do(method, path string, v any, want int) []byte {
	c.t.Helper()
	b, _ := json.Marshal(v)
	r := httptest.NewRequest(method, path, bytes.NewReader(b))
	r.Header.Set("X-Tagesform", "1")
	for _, k := range c.c {
		r.AddCookie(k)
	}
	w := httptest.NewRecorder()
	c.h.ServeHTTP(w, r)
	if w.Code != want {
		c.t.Fatalf("%s %s: %d statt %d: %s", method, path, w.Code, want, w.Body)
	}
	if k := w.Result().Cookies(); len(k) > 0 {
		c.c = k
	}
	return w.Body.Bytes()
}

func rpc(t *testing.T, h http.Handler, tok, payload string, want int) string {
	t.Helper()
	r := httptest.NewRequest("POST", "/mcp", strings.NewReader(payload))
	r.Header.Set("Authorization", "Bearer "+tok)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("mcp %d: %s", w.Code, w.Body)
	}
	return w.Body.String()
}

func TestTwoUsersStayIsolated(t *testing.T) {
	a := testApp(t)
	h := a.routes()
	vater, sohn := &client{t: t, h: h}, &client{t: t, h: h}
	vater.do("POST", "/api/setup", creds{Code: "falsch", Name: "vater", Password: "passwort-eins"}, 403)
	vater.do("POST", "/api/setup", creds{Code: "einrichtungscode", Name: "vater", Password: "passwort-eins"}, 200)
	sohn.do("POST", "/api/setup", creds{Code: "einrichtungscode", Name: "zweiter", Password: "passwort-zwei"}, 409)
	sohn.do("GET", "/api/report", nil, 401)
	var inv struct{ Code string }
	_ = json.Unmarshal(vater.do("POST", "/api/invites", map[string]any{}, 200), &inv)
	sohn.do("POST", "/api/invite/accept", creds{Code: inv.Code, Name: "vater", Password: "passwort-zwei"}, 409) // Name belegt: Link bleibt gültig
	sohn.do("POST", "/api/invite/accept", creds{Code: inv.Code, Name: "sohn", Password: "passwort-zwei"}, 200)
	(&client{t: t, h: h}).do("POST", "/api/invite/accept", creds{Code: inv.Code, Name: "fremd", Password: "passwort-drei"}, 403)
	sohn.do("POST", "/api/goal", map[string]int{"minutes": 60}, 400)
	sohn.do("POST", "/api/goal", map[string]int{"minutes": 570}, 200)
	if s := string(sohn.do("GET", "/api/status", nil, 200)); !strings.Contains(s, `"sleep_goal":570`) {
		t.Fatal(s)
	}
	if s := string(vater.do("GET", "/api/status", nil, 200)); !strings.Contains(s, `"sleep_goal":480`) {
		t.Fatal(s)
	}
	sohn.do("GET", "/api/users", nil, 403)
	sohn.do("POST", "/api/invites", map[string]any{}, 403)

	ins := func(uid int64, steps int) {
		var b strings.Builder
		for i := 0; i < 30; i++ {
			fmt.Fprintf(&b, `{"timestamp":"2026-12-02T%02d:%02d:00+01:00","entryData":{"hr":1.%d,"stepCount":%d}}`+"\n", 8+i/6, i%6*10, i%9+1, steps)
		}
		if _, _, err := ingest(a.db, uid, "activity", strings.NewReader(b.String()), func() error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	ins(1, 111)
	ins(2, 222)
	if s := string(vater.do("GET", "/api/report?days=14", nil, 200)); !strings.Contains(s, `"steps":3330`) || strings.Contains(s, "6660") {
		t.Fatal("Vater sieht falsche Daten")
	}
	if s := string(sohn.do("GET", "/api/report?days=14", nil, 200)); !strings.Contains(s, `"steps":6660`) || strings.Contains(s, "3330") {
		t.Fatal("Sohn sieht falsche Daten")
	}
	var tk struct{ Token string }
	_ = json.Unmarshal(sohn.do("POST", "/api/tokens", map[string]any{}, 200), &tk)
	call := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"aktivitaet","arguments":{"tage":14,"user_id":1}}}`
	if s := rpc(t, h, tk.Token, call, 200); !strings.Contains(s, "6660") || strings.Contains(s, "3330") {
		t.Fatal("MCP nicht isoliert", s)
	}
	rpc(t, h, "x", call, 401)
	vater.do("DELETE", "/api/tokens/1", nil, 200) // fremdes Token: wirkungslos
	rpc(t, h, tk.Token, call, 200)
	sohn.do("DELETE", "/api/tokens/1", nil, 200)
	rpc(t, h, tk.Token, call, 401)
	// Löschen trifft nur das eigene Konto.
	vater.do("POST", "/api/account/delete", creds{Password: "passwort-eins"}, 409)
	sohn.do("POST", "/api/account/delete", creds{Password: "passwort-zwei"}, 200)
	var c1, c2 int
	_ = a.db.QueryRow(`SELECT COUNT(*) FROM records WHERE user_id=1`).Scan(&c1)
	_ = a.db.QueryRow(`SELECT COUNT(*) FROM records WHERE user_id=2`).Scan(&c2)
	if c1 != 30 || c2 != 0 {
		t.Fatal("Löschung", c1, c2)
	}
}

func TestCSRFAndRateLimit(t *testing.T) {
	a := testApp(t)
	h := a.routes()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/api/login", strings.NewReader("{}")))
	if w.Code != 403 {
		t.Fatal("CSRF-Schutz fehlt", w.Code)
	}
	c := &client{t: t, h: h}
	for i := 0; i < 8; i++ {
		c.do("POST", "/api/login", creds{Name: "x", Password: "y"}, 401)
	}
	c.do("POST", "/api/login", creds{Name: "X", Password: "y"}, 429)
}

func addUser(t *testing.T, a *app, id int) {
	if _, err := a.db.Exec(`INSERT INTO users(id,name,pw,created) VALUES(?,?,'',0)`, id, fmt.Sprint("u", id)); err != nil {
		t.Fatal(err)
	}
}

func TestConnectAndSync(t *testing.T) {
	setUmask()
	a := testApp(t)
	addUser(t, a, 1)
	if err := a.connect(1, "a@example.com", "falsch"); err == nil {
		t.Fatal("falsches Passwort akzeptiert")
	}
	if err := a.connect(1, "--help", "richtig"); err == nil {
		t.Fatal("Flag als E-Mail")
	}
	if err := a.connect(1, "a@example.com", "richtig"); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(a.sessionFile(1)); err != nil || fi.Mode().Perm()&0o077 != 0 {
		t.Fatal("Sitzungsdatei", err)
	}
	if err := a.connect(1, "b@example.com", "richtig"); err == nil || !strings.Contains(err.Error(), "anderes") {
		t.Fatal("fremdes Suunto-Konto würde Daten mischen")
	}
	a.syncUser(1, false)
	var raw string
	_ = a.db.QueryRow(`SELECT raw FROM records WHERE stream='workouts'`).Scan(&raw)
	if raw == "" || strings.Contains(raw, "GEO") {
		t.Fatal("Workout fehlt oder enthält Ortsdaten", raw)
	}
	ok := a.state(1, "sleep").LastOK
	// Teilabruf mit Fehler darf nichts übernehmen und last_ok nicht verändern.
	os.WriteFile(filepath.Join(a.userDir(1), "kaputt"), nil, 0o600)
	err := a.syncStream(1, a.state(1, "recovery"), time.Now())
	st := a.state(1, "recovery")
	var n int
	_ = a.db.QueryRow(`SELECT COUNT(*) FROM records WHERE stream='recovery'`).Scan(&n)
	if err == nil || n != 0 || st.Fails != 1 || st.Error == "" || st.LastOK < ok || st.wait() != 2*time.Hour {
		t.Fatal("Fehlerbehandlung", err, n, st)
	}
	os.Remove(filepath.Join(a.userDir(1), "kaputt"))
	os.WriteFile(filepath.Join(a.userDir(1), "abgelaufen"), nil, 0o600)
	if err = a.syncStream(1, a.state(1, "sleep"), time.Now()); !errors.Is(err, errAuth) {
		t.Fatal(err)
	}
}

func put(t *testing.T, a *app, stream string, lines ...string) {
	t.Helper()
	if _, bad, err := ingest(a.db, 1, stream, strings.NewReader(strings.Join(lines, "\n")), func() error { return nil }); err != nil || bad > 0 {
		t.Fatal(bad, err)
	}
}

func TestMetrics(t *testing.T) {
	a := testApp(t)
	addUser(t, a, 1)
	sl := func(id int, s, e string, nap bool, hrv int) string {
		q := `,"quality":0.64`
		if nap {
			q = ""
		}
		return fmt.Sprintf(`{"timestamp":"%s","entryData":{"sleepId":%d,"bedtimeStart":"%s","bedtimeEnd":"%s","isNap":%v,"deepSleepDuration":3600,"lightSleepDuration":18000,"remSleepDuration":3600,"duration":99999,"wakeAfterSleepOnsetDuration":3420,"avgHrv":%d,"hrAvg":1.0833%s}}`, s, id, s, e, nap, hrv, q)
	}
	put(t, a, "sleep", sl(1, "2026-12-02T23:09:00+01:00", "2026-12-03T06:00:00+01:00", false, 25), sl(1, "2026-12-02T23:09:00+01:00", "2026-12-03T08:02:00+01:00", false, 25),
		sl(2, "2026-12-03T10:00:00+01:00", "2026-12-03T10:30:00+01:00", true, 90))
	var act []string
	for i := 0; i < 144; i++ { // abgelegt: 0 Schritte, flacher Puls
		act = append(act, fmt.Sprintf(`{"timestamp":"2026-11-30T%02d:%02d:00+01:00","entryData":{"hr":%v,"stepCount":0}}`, i/6, i%6*10, 1.33+float64(i%5)*0.02))
	}
	for i := 0; i < 72; i++ { // getragen
		act = append(act, fmt.Sprintf(`{"timestamp":"2026-12-01T%02d:%02d:00+01:00","entryData":{"hr":%v,"stepCount":%d}}`, 8+i/6, i%6*10, 1.1+float64(i%9)*0.05, i%7*10))
	}
	put(t, a, "activity", act...)
	put(t, a, "activity", act...) // Doppelte zählen nur einmal
	put(t, a, "recovery", `{"timestamp":"2026-12-01T02:00:00+01:00","entryData":{"balance":0.7}}`,
		`{"timestamp":"2026-11-30T12:00:00+01:00","entryData":{"balance":0.99}}`, `{"timestamp":"2026-11-30T12:30:00+01:00","entryData":{"balance":0.99}}`, `{"timestamp":"2026-11-30T13:00:00+01:00","entryData":{"balance":0.99}}`,
		`{"timestamp":"2026-12-03T07:00:00+01:00","entryData":{"balance":0.80}}`, `{"timestamp":"2026-12-03T07:30:00+01:00","entryData":{"balance":0.85}}`, `{"timestamp":"2026-12-03T08:30:00+01:00","entryData":{"balance":0.88}}`)
	r, err := buildReport(a.db, 1, 14, a.now(), a.loc)
	if err != nil {
		t.Fatal(err)
	}
	by := map[string]Day{}
	for _, d := range r.Days {
		by[d.Date] = d
	}
	d := by["2026-12-03"]
	if d.Sleep == nil || d.Sleep.AsleepMin != 420 || d.Sleep.AwakeMin != 57 || d.Sleep.End != "2026-12-03T08:02" || d.NapMin != 420 || r.SleepNights != 1 {
		t.Fatalf("Schlaf %+v", d)
	}
	if r.HRV.NRecent != 1 || r.HRV.Position != "unbekannt" || r.HRV.Recent != nil {
		t.Fatalf("HRV darf nicht geraten werden %+v", r.HRV)
	}
	if by["2026-11-30"].Steps != nil || by["2026-11-30"].OffHours != 24 {
		t.Fatalf("abgelegt %+v", by["2026-11-30"])
	}
	if x := by["2026-12-01"]; !x.Complete || x.WearHours != 12 || *x.Steps != 2110 {
		t.Fatalf("getragen %+v", x)
	}
	if d.RecoveryMorning == nil || *d.RecoveryMorning != 88 || r.RecoveryNowAt != "2026-12-03T08:30" || by["2026-11-30"].RecoveryMorning != nil {
		t.Fatalf("Erholung %v %v", d.RecoveryMorning, r.RecoveryNowAt)
	}
	if by["2026-11-25"].Steps != nil || by["2026-11-25"].Sleep != nil {
		t.Fatal("Lücke gefüllt")
	}
}

func TestBaselineAndSince(t *testing.T) {
	var base []float64
	for i := 0; i < 20; i++ {
		base = append(base, 30+float64(i%5))
	}
	if b := baseline([]float64{20, 21, 22}, base, 2); b.Position != "unter" {
		t.Fatal(b)
	}
	if b := baseline([]float64{32, 32, 33}, base, 2); b.Position != "im" {
		t.Fatal(b)
	}
	if b := baseline([]float64{32, 32, 33}, base[:13], 2); b.Position != "unbekannt" {
		t.Fatal(b)
	}
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		s    streamState
		want string
	}{{streamState{}, "2025-12-03"}, {streamState{LastOK: now.Unix(), LastDeep: now.Unix()}, "2026-11-29"}, {streamState{LastOK: now.Unix()}, "2026-10-19"},
		{streamState{LastOK: now.AddDate(0, 0, -60).Unix()}, "2026-09-30"}} {
		if got, _ := sinceArg(c.s, now); got != c.want {
			t.Fatal(got, c.want)
		}
	}
}

func TestBadLines(t *testing.T) {
	a := testApp(t)
	addUser(t, a, 1)
	if n, bad, err := ingest(a.db, 1, "recovery", strings.NewReader("kaputt\n"+`{"timestamp":"2026-12-02T10:00:00+01:00","entryData":{"balance":1}}`), func() error { return nil }); n != 1 || bad != 1 || err != nil {
		t.Fatal(n, bad, err)
	}
	if _, _, err := ingest(a.db, 1, "recovery", strings.NewReader("<html>"), func() error { return nil }); err == nil {
		t.Fatal("Formatwechsel nicht erkannt")
	}
}

func TestSyncAlarm(t *testing.T) {
	a := testApp(t)
	addUser(t, a, 1)
	now := a.now()
	set := func(stream string, fails int, lastOK time.Time, msg string) {
		ok := int64(0)
		if !lastOK.IsZero() {
			ok = lastOK.Unix()
		}
		if _, err := a.db.Exec(`INSERT INTO sync_state(user_id,stream,last_ok,fails,error) VALUES(1,?,?,?,?)
		 ON CONFLICT DO UPDATE SET last_ok=excluded.last_ok,fails=excluded.fails,error=excluded.error`, stream, ok, fails, msg); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := a.db.Exec(`UPDATE users SET connected=1 WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	set("sleep", 5, now.Add(-30*time.Hour), errNet.Error())
	if x := a.alarm(1, now); x == nil || x.Cause != "netz" || !strings.Contains(x.Text, "30 Stunden") {
		t.Fatal("Netzausfall", x)
	}
	set("recovery", 4, now.Add(-72*time.Hour), "suuntool-Fehler (Code 9)")
	if x := a.alarm(1, now); x == nil || x.Cause != "suunto" || !strings.Contains(x.Text, "3 Tagen") || !strings.Contains(x.Text, "Code 9") {
		t.Fatal("Suunto-Ausfall", x)
	}
	set("recovery", 0, now, "")
	set("sleep", 2, now.Add(-30*time.Hour), errNet.Error()) // zu wenige Versuche
	if x := a.alarm(1, now); x != nil {
		t.Fatal("Fehlalarm bei wenigen Versuchen", x)
	}
	set("sleep", 9, now.Add(-2*time.Hour), errNet.Error()) // letzter Erfolg zu frisch
	if x := a.alarm(1, now); x != nil {
		t.Fatal("Fehlalarm kurz nach Erfolg", x)
	}
	set("sleep", 3, time.Time{}, "Suunto verweigert den Zugriff")
	if x := a.alarm(1, now); x == nil || !strings.Contains(x.Text, "Noch kein Abruf") {
		t.Fatal("nie erfolgreich", x)
	}
	if _, err := a.db.Exec(`UPDATE users SET connected=0 WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	if x := a.alarm(1, now); x != nil {
		t.Fatal("Alarm trotz getrennter Verbindung", x)
	}
}
