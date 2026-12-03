package main

import (
	"database/sql"
	"fmt"
	"math"
	"net/http"
	"sort"
	"time"
)

// Übungszähler. Jeder Tipp ist ein eigener Eintrag, damit „rückgängig“ genau
// den letzten Tipp zurücknimmt.

var exercises = []string{"klimmzug", "liegestuetz", "kniebeuge"}
var exerciseName = map[string]string{"klimmzug": "Klimmzüge", "liegestuetz": "Liegestütze", "kniebeuge": "Kniebeugen"}

func loadReps(db *sql.DB, uid int64, from, to string) (map[string]map[string]int, error) {
	rows, err := db.Query(`SELECT date,kind,SUM(n) FROM reps WHERE user_id=? AND date>=? AND date<=? GROUP BY date,kind`, uid, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	m := map[string]map[string]int{}
	for rows.Next() {
		var d, k string
		var n int
		if err = rows.Scan(&d, &k, &n); err != nil {
			return nil, err
		}
		if m[d] == nil {
			m[d] = map[string]int{}
		}
		m[d][k] = n
	}
	return m, rows.Err()
}

func (a *app) addReps(w http.ResponseWriter, r *http.Request, u *user) {
	var c struct {
		Date, Kind string
		N          int
		Undo       bool
	}
	if !body(w, r, &c) {
		return
	}
	now := a.now().In(a.loc)
	d, err := time.ParseInLocation(iso, c.Date, a.loc)
	if err != nil || c.Date > now.Format(iso) || d.Before(now.AddDate(0, 0, -8)) {
		fail(w, 400, "Nur die letzten 7 Tage lassen sich ändern")
		return
	}
	if exerciseName[c.Kind] == "" || !c.Undo && (c.N < 1 || c.N > 100) {
		fail(w, 400, "ungültige Angabe")
		return
	}
	if c.Undo {
		_, err = a.db.Exec(`DELETE FROM reps WHERE id=(SELECT MAX(id) FROM reps WHERE user_id=? AND date=? AND kind=?)`, u.ID, c.Date, c.Kind)
	} else {
		_, err = a.db.Exec(`INSERT INTO reps(user_id,date,ts,kind,n) VALUES(?,?,?,?,?)`, u.ID, c.Date, now.Unix(), c.Kind, c.N)
	}
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	m, err := loadReps(a.db, u.ID, c.Date, c.Date)
	if err != nil {
		fail(w, 500, "Datenbankfehler")
		return
	}
	reply(w, 200, map[string]int{"total": m[c.Date][c.Kind]})
}

func repTotal(d Day) (n int) {
	for _, v := range d.Reps {
		n += v
	}
	return
}

// repScore macht Übungen vergleichbar: 1 je Übung entspricht dem eigenen
// Durchschnitt seit dem ersten Eintrag (10 Klimmzüge sind nicht 10 Kniebeugen).
func repScore(D []Day) (score []float64, start int) {
	start = -1
	mean := map[string]float64{}
	for i, d := range D {
		if repTotal(d) > 0 && start < 0 {
			start = i
		}
		for k, v := range d.Reps {
			mean[k] += float64(v)
		}
	}
	score = make([]float64, len(D))
	if start < 0 {
		return
	}
	for i := start; i < len(D); i++ {
		for k, v := range D[i].Reps {
			score[i] += float64(v) / (mean[k] / float64(len(D)-start))
		}
	}
	return
}

// repPatterns vergleicht die Nacht nach Tagen mit vielen und mit wenigen
// Wiederholungen. Gemeldet wird nur, was über das normale Schwanken hinausgeht.
func repPatterns(D []Day, hard func(date string) bool) []string {
	score, start := repScore(D)
	if start < 0 {
		return nil
	}
	type pair struct {
		s     float64
		night *Sleep
	}
	var ps []pair
	for i := start; i+1 < len(D); i++ {
		// Tage ohne Eintrag zählen nur, wenn die Uhr getragen wurde; fordernde Trainings würden das Bild verfälschen.
		if D[i+1].Sleep == nil || hard(D[i].Date) || score[i] == 0 && !D[i].Complete {
			continue
		}
		ps = append(ps, pair{score[i], D[i+1].Sleep})
	}
	if len(ps) < 24 {
		return []string{fmt.Sprintf("Übungen: erst %d von 24 nötigen Vergleichsnächten. Bis dahin gibt es noch keine Aussage.", len(ps))}
	}
	sort.SliceStable(ps, func(i, j int) bool { return ps[i].s < ps[j].s })
	third := len(ps) / 3
	lo, hi := ps[:third], ps[len(ps)-third:]
	if lo[third-1].s >= hi[0].s*0.9 {
		return []string{"Übungen: deine Tage ähneln sich zu sehr für einen Vergleich. Abwechselnd viele und wenige Wiederholungen machen ihn möglich."}
	}
	out := []string{}
	for _, c := range []struct {
		name, up, down, unit string
		min                  float64
		get                  func(*Sleep) *float64
	}{
		{"Schlafdauer", "länger", "kürzer", "Min.", 15, func(s *Sleep) *float64 { return ptr(float64(s.AsleepMin)) }},
		{"HRV in der Nacht", "höher", "niedriger", "ms", 2, func(s *Sleep) *float64 { return s.HRV }},
		{"Puls im Schlaf", "höher", "niedriger", "Schläge", 2, func(s *Sleep) *float64 {
			if s.HRAvg == nil {
				return nil
			}
			return ptr(float64(*s.HRAvg))
		}},
	} {
		pick := func(p []pair) (v []float64) {
			for _, x := range p {
				if f := c.get(x.night); f != nil {
					v = append(v, *f)
				}
			}
			return
		}
		a, b := pick(lo), pick(hi)
		if len(a) < 8 || len(b) < 8 {
			out = append(out, fmt.Sprintf("Übungen und %s: zu wenige Nächte mit Messwert.", c.name))
			continue
		}
		diff, clear := compare(a, b, c.min)
		if !clear {
			out = append(out, fmt.Sprintf("Übungen und %s: kein klarer Unterschied.", c.name))
			continue
		}
		w := c.up
		if diff < 0 {
			w = c.down
		}
		out = append(out, fmt.Sprintf("%s: nach Tagen mit vielen Wiederholungen im Schnitt %.0f %s %s als nach Tagen mit wenigen (je %d Nächte).", c.name, math.Abs(diff), c.unit, w, min(len(a), len(b))))
	}
	return out
}

func meanVar(v []float64) (m, s float64) {
	for _, x := range v {
		m += x
	}
	m /= float64(len(v))
	for _, x := range v {
		s += (x - m) * (x - m)
	}
	return m, s / float64(len(v)-1)
}

// compare liefert b − a und ob der Unterschied groß genug und mehr als Zufallsschwankung ist.
func compare(a, b []float64, least float64) (diff float64, clear bool) {
	ma, va := meanVar(a)
	mb, vb := meanVar(b)
	diff = mb - ma
	se := math.Sqrt(va/float64(len(a)) + vb/float64(len(b)))
	return diff, math.Abs(diff) >= least && math.Abs(diff) >= 2.5*se
}
