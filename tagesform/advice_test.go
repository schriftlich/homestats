package main

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"strings"
	"testing"
	"time"
)

// rep baut einen Bericht: nights = Schlafminuten der letzten Nächte (letzte = heute), tr = Trainings je Tagesabstand.
func rep(now time.Time, nights []int, tr map[int]Workout) *Report {
	r := &Report{To: now.Format(iso), DataAgeHours: ptr(1.0)}
	for k := 89; k >= 0; k-- {
		d := now.AddDate(0, 0, -k)
		x := Day{Date: d.Format(iso)}
		if k < len(nights) {
			s := time.Date(d.Year(), d.Month(), d.Day(), 7, 0, 0, 0, now.Location())
			m := nights[len(nights)-1-k]
			x.Sleep = &Sleep{AsleepMin: m, t1: s, t0: s.Add(-time.Duration(m) * time.Minute), HRV: ptr(30.0), HRAvg: ptr(60)}
		}
		if w, ok := tr[k]; ok {
			w.Date, w.startMillis = x.Date, d.Add(-2*time.Hour).UnixMilli()
			r.Workouts = append(r.Workouts, w)
		}
		r.Days = append(r.Days, x)
	}
	return r
}

func TestAdvice(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/Berlin")
	now := time.Date(2026, 12, 4, 9, 0, 0, 0, loc) // Freitag
	ok := []int{480, 480, 480, 480, 480, 480, 480}
	run := Workout{Minutes: 40, Sport: "Laufen", sportID: 1, Effort: "mittel"}
	hard := Workout{Minutes: 50, Sport: "Laufen", sportID: 1, Effort: "fordernd"}
	many := func(m map[int]Workout) map[int]Workout {
		for k := 5; k <= 60; k += 3 {
			m[k] = run
		}
		return m
	}
	based := func(r *Report) *Report {
		r.HRV = Baseline{Low: ptr(25.), High: ptr(35.), NBase: 30, Position: "im"}
		r.SleepHR = Baseline{Low: ptr(55.), High: ptr(65.), NBase: 30, Position: "im"}
		return r
	}
	restart := map[int]Workout{1: run, 2: run, 39: run}
	tired := based(rep(now, []int{480, 480, 290}, many(map[int]Workout{})))
	tired.Days[89].Sleep.HRV = ptr(20.)
	stale := rep(now, ok, many(map[int]Workout{}))
	stale.DataAgeHours = ptr(60.)
	for _, c := range []struct {
		name, group, feel, level, conf, text string
		r                                    *Report
	}{
		{"Wiedereinstieg", "erwachsen", "", "locker", "gering", "Pause von rund 5 Wochen", rep(now, []int{480}, restart)},
		{"normal", "erwachsen", "", "normal", "gut", "", based(rep(now, ok, many(map[int]Workout{})))},
		{"fit", "erwachsen", "fit", "fordernd", "gut", "", based(rep(now, ok, many(map[int]Workout{})))},
		{"fit nach harter Einheit", "erwachsen", "fit", "locker", "gut", "Vorgestern", based(rep(now, ok, many(map[int]Workout{2: hard})))},
		{"krank schlägt alles", "erwachsen", "krank", "ruhe", "gut", "112", based(rep(now, ok, many(map[int]Workout{0: run})))},
		{"müde und kurz", "erwachsen", "", "ruhe", "mittel", "angespannter", tired},
		{"heute trainiert", "erwachsen", "", "geschafft", "gut", "Für heute reicht es", based(rep(now, ok, many(map[int]Workout{0: run})))},
		{"alte Daten", "erwachsen", "fit", "locker", "gering", "älter", stale},
		{"Nacht noch unvollständig", "erwachsen", "", "normal", "gering", "vorläufig", func() *Report {
			r := based(rep(now, []int{480, 480, 480, 200}, many(map[int]Workout{})))
			r.Days[89].Sleep.t1 = now.Add(-10 * time.Minute)
			return r
		}()},
		{"Jugend", "jugend", "fit", "normal", "gut", "Spaß", based(rep(now, ok, many(map[int]Workout{})))},
		{"Jugend Schmerz", "jugend", "schmerzen", "ruhe", "gut", "Eltern", based(rep(now, ok, nil))},
		{"ohne Angabe", "", "", "", "", "", rep(now, ok, nil)},
		{"leer", "erwachsen", "", "locker", "gering", "keine Uhrdaten", func() *Report { r := rep(now, nil, nil); r.DataAgeHours = nil; return r }()},
	} {
		a := buildAdvice(c.r, c.group, c.feel, 480, 3, -1, false, now, loc)
		b, _ := json.Marshal(a)
		if a.Level != c.level || a.Confidence != c.conf || !strings.Contains(string(b), c.text) {
			t.Errorf("%s: %s", c.name, b)
		}
		if strings.Contains(string(b), "TSS") || c.group == "jugend" && (strings.Contains(string(b), "Kraft") || strings.Contains(string(b), "Einheit")) {
			t.Errorf("%s: Wortwahl %s", c.name, b)
		}
		if c.group != "" && len(a.Plan) != 7 {
			t.Errorf("%s: Plan %v", c.name, a.Plan)
		}
	}
	// Plan: nie zwei Vorschläge hintereinander, nie mehr als das Ziel.
	for wd := 0; wd < 7; wd++ {
		x := now.AddDate(0, 0, wd)
		a := buildAdvice(based(rep(x, ok, many(map[int]Workout{}))), "erwachsen", "", 480, 4, -1, false, x, loc)
		n := 0
		for i, p := range a.Plan {
			if p.State == "vorschlag" {
				n++
				if i > 0 && a.Plan[i-1].State != "frei" && a.Plan[i-1].State != "vorbei" {
					t.Error("Plan ohne Pause", a.Plan)
				}
			}
			if p.State == "geschafft" {
				n++
			}
		}
		if n > 4 {
			t.Error("Plan zu voll", a.Plan)
		}
		if buildAdvice(based(rep(x, ok, nil)), "erwachsen", "", 480, 3, -1, true, x, loc).Level != "locker" {
			t.Error("nach Krankheit")
		}
		if a.Evening == "" || !strings.Contains(a.Evening, "22:30") {
			t.Error(a.Evening)
		}
	}
}

func TestEffort(t *testing.T) {
	for _, c := range []struct {
		tss float64
		min int
		w   string
	}{{102, 50, "fordernd"}, {61, 94, "mittel"}, {13, 22, "leicht"}, {0, 20, ""}} {
		if g := effort(&c.tss, c.min); g != c.w {
			t.Error(c, g)
		}
	}
	if effort(nil, 30) != "" {
		t.Error("ohne Pulsdaten geraten")
	}
}

func TestProfileAndCheckin(t *testing.T) {
	a := testApp(t)
	h := a.routes()
	v := &client{t: t, h: h}
	v.do("POST", "/api/setup", map[string]string{"code": "einrichtungscode", "name": "Vater", "password": "sehr-geheim-1"}, 200)
	var inv struct{ Code string }
	json.Unmarshal(v.do("POST", "/api/invites", map[string]any{}, 200), &inv)
	s := &client{t: t, h: h}
	s.do("POST", "/api/invite/accept", map[string]string{"code": inv.Code, "name": "Sohn", "password": "sehr-geheim-2"}, 200)
	s.do("POST", "/api/profile", map[string]any{"group": "jugend"}, 200)
	s.do("POST", "/api/profile", map[string]any{"group": "erwachsen"}, 403)
	s.do("POST", "/api/profile", map[string]any{"id": 1, "group": "jugend"}, 403)
	v.do("POST", "/api/profile", map[string]any{"id": 2, "group": "jugend"}, 200)
	v.do("POST", "/api/profile", map[string]any{"traindays": 4}, 200)
	v.do("POST", "/api/profile", map[string]any{"traindays": 9}, 400)
	if x := string(s.do("GET", "/api/status", nil, 200)); !strings.Contains(x, `"sleep_goal":540`) || !strings.Contains(x, `"train_days":3`) {
		t.Fatal(x)
	}
	s.do("POST", "/api/checkin", map[string]any{"feel": "krank"}, 200)
	s.do("POST", "/api/checkin", map[string]any{"feel": "müde"}, 400)
	if x := string(s.do("GET", "/api/advice", nil, 200)); !strings.Contains(x, "auskurieren") {
		t.Fatal(x)
	}
	if x := string(v.do("GET", "/api/advice", nil, 200)); strings.Contains(x, "krank") {
		t.Fatal("fremdes Befinden sichtbar", x)
	}
	s.do("POST", "/api/checkin", map[string]any{"feel": ""}, 200)
	if x := string(s.do("GET", "/api/advice", nil, 200)); strings.Contains(x, "auskurieren") {
		t.Fatal(x)
	}
}

func TestMigration(t *testing.T) {
	p := t.TempDir() + "/alt.db"
	db, err := openDB(p)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{`ALTER TABLE users DROP COLUMN age_group`, `ALTER TABLE users DROP COLUMN train_days`, `DROP TABLE checkins`, `INSERT INTO users(id,name,pw,created) VALUES(1,'x','y',1)`} {
		if _, err = db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()
	for i := 0; i < 2; i++ {
		if db, err = openDB(p); err != nil {
			t.Fatal(err)
		}
		var n int
		if db.QueryRow(`SELECT train_days FROM users WHERE id=1 AND age_group=''`).Scan(&n) != nil || n != 3 {
			t.Fatal("Migration", n)
		}
		db.Close()
	}
}

// Spielt viele zufällige Lagen durch und prüft Regeln, die immer gelten müssen.
func TestAdviceRules(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/Berlin")
	rnd := rand.New(rand.NewSource(7))
	feels := []string{"", "fit", "normal", "muede", "krank", "schmerzen"}
	bad := map[string]int{}
	check := func(ok bool, what string, a *Advice) {
		if !ok {
			if bad[what]++; bad[what] == 1 {
				b, _ := json.Marshal(a)
				t.Errorf("%s: %s", what, b)
			}
		}
	}
	for i := 0; i < 20000; i++ {
		now := time.Date(2026, 1, 1+rnd.Intn(364), rnd.Intn(24), rnd.Intn(60), 0, 0, loc)
		tr := map[int]Workout{}
		for k, p := 0, rnd.Float64(); k < 89; k++ {
			if rnd.Float64() < p {
				m, e := 5+rnd.Intn(90), []string{"", "leicht", "mittel", "fordernd"}[rnd.Intn(4)]
				tr[k] = Workout{Minutes: m, Sport: "Laufen", sportID: []int{1, 23, 58}[rnd.Intn(3)], Effort: e, RecoveryH: float64(rnd.Intn(60))}
			}
		}
		r := rep(now, func() (v []int) {
			for k := 0; k < rnd.Intn(80); k++ {
				v = append(v, 200+rnd.Intn(350))
			}
			return
		}(), tr)
		if rnd.Intn(3) > 0 {
			r.HRV = Baseline{Low: ptr(25 + rnd.Float64()*10), High: ptr(40.), NBase: 20, Position: "im"}
			r.SleepHR = Baseline{Low: ptr(50.), High: ptr(55 + rnd.Float64()*10), NBase: 20, Position: "im"}
		}
		if rnd.Intn(6) == 0 {
			r.DataAgeHours = ptr(80.)
		}
		feel, group, target, sick := feels[rnd.Intn(6)], []string{"erwachsen", "jugend"}[rnd.Intn(2)], 2+rnd.Intn(3), rnd.Intn(8) == 0
		a := buildAdvice(r, group, feel, 480, target, -1, sick, now, loc)
		b, _ := json.Marshal(a)
		s := string(b)
		T := trainDays(r.Workouts)
		train := a.Level == "normal" || a.Level == "fordernd" || a.Level == "locker"
		ill := feel == "krank" || feel == "schmerzen"
		check(!strings.Contains(s, ".."), "doppelter Punkt", a)
		check(!strings.Contains(s, "TSS"), "Fachwort", a)
		check(!ill || a.Level == "ruhe" && a.Safety != "", "krank", a)
		check(!train || now.Hour() >= 5 && now.Hour() < 21, "Training nachts", a)
		check(!(sick && !ill) || a.Level != "normal" && a.Level != "fordernd", "gleich nach Krankheit voll", a)
		check(T[now.AddDate(0, 0, -1).Format(iso)] == nil || a.Level != "normal" && a.Level != "fordernd", "nach Trainingstag voll", a)
		check(T[r.To] == nil || ill || a.Level == "geschafft", "heute trainiert", a)
		check(a.Title != "" && a.What != "" && len(a.Plan) == 7, "leer", a)
		check(group != "jugend" || !strings.Contains(s, "Kraft") && !strings.Contains(s, "Einheit"), "Jugend", a)
		for k, p := range a.Plan {
			check(p.State != "vorschlag" || k == 0 || a.Plan[k-1].State != "vorschlag" && a.Plan[k-1].State != "geschafft", "Plan ohne Pause", a)
			check(!(p.Date == a.Date && p.State == "vorschlag") || train, "Plan widerspricht heute", a)
			check(!(p.Date == a.Date && a.Level == "normal" && group == "erwachsen") || p.State == "vorschlag", "heute fehlt im Plan", a)
		}
		var h, m int
		if n, _ := fmt.Sscanf(a.Evening, "Mit Licht aus gegen %d:%d", &h, &m); n == 2 && now.Hour() >= 18 && h >= 18 {
			check(h*60+m >= now.Hour()*60+now.Minute(), "Bettzeit vorbei", a)
		}
	}
	for k, v := range bad {
		t.Log(k, v)
	}
}
