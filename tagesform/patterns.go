package main

import (
	"fmt"
	"sort"
	"time"
)

// Weitere Zusammenhänge aus vorhandenen Daten. Wie bei den übrigen Mustern:
// Beobachtungen, keine Ursachen, und erst ab genug Vergleichstagen.

const (
	feelNeed  = 10 // Morgen-Checks je Gruppe
	lateHour  = 19 // Training ab dieser Startzeit gilt als spät
	lateNeed  = 6  // Trainingsabende je Gruppe
	feelShort = 15 // Toleranz unter dem Schlafziel, die noch als „lang“ gilt
)

// feelPattern vergleicht den Morgen-Check mit der Schlafdauer der Nacht davor.
// Krank und Schmerzen bleiben außen vor: Sie hängen selten am Schlaf.
func feelPattern(D []Day, feels map[string]string, goal int) string {
	var long, short []float64
	seen := false
	for _, d := range D {
		f, ok := feels[d.Date]
		if !ok {
			continue
		}
		seen = true
		if d.Sleep == nil || (f != "fit" && f != "normal" && f != "muede") {
			continue
		}
		v := 0.0
		if f == "fit" {
			v = 1
		}
		if d.Sleep.AsleepMin >= goal-feelShort {
			long = append(long, v)
		} else {
			short = append(short, v)
		}
	}
	if !seen {
		return "Schlaf und Befinden: Trag morgens unter „Wie fühlst du dich heute?“ ein, wie es dir geht. Nach einigen Wochen zeigt sich, wie viel Schlaf du brauchst, um fit zu sein."
	}
	if len(long) < feelNeed || len(short) < feelNeed {
		return fmt.Sprintf("Schlaf und Befinden: erst %d Morgen-Checks nach Nächten ab %s und %d nach kürzeren. Nötig sind je %d.", len(long), hm(goal), len(short), feelNeed)
	}
	sum := func(v []float64) (n int) {
		for _, x := range v {
			n += int(x)
		}
		return
	}
	if _, clear := compare(short, long, 0.15); clear {
		return fmt.Sprintf("Nach Nächten ab %s warst du an %d von %d Tagen fit, nach kürzeren an %d von %d.", hm(goal), sum(long), len(long), sum(short), len(short))
	}
	return fmt.Sprintf("Zwischen Schlafdauer und Befinden zeigt sich bisher kein klarer Unterschied: fit an %d von %d Tagen nach Nächten ab %s, an %d von %d nach kürzeren.", sum(long), len(long), hm(goal), sum(short), len(short))
}

// latePatterns vergleicht die Nacht nach Trainings ab 19 Uhr mit der nach
// früheren Trainings. Tage ohne Training bleiben außen vor, damit nur die
// Uhrzeit verglichen wird, nicht Training gegen Ruhetag.
func latePatterns(D []Day, ws []Workout, T map[string]*trainDay, loc *time.Location) []string {
	latest := map[string]int{} // späteste Startzeit je Tag in Minuten
	for _, w := range ws {
		if T[w.Date] == nil || noTraining[w.sportID] {
			continue
		}
		t := time.UnixMilli(w.startMillis).In(loc)
		if m := t.Hour()*60 + t.Minute(); m > latest[w.Date] {
			latest[w.Date] = m
		}
	}
	var late, early []*Sleep
	for i := 0; i+1 < len(D); i++ {
		m, ok := latest[D[i].Date]
		if !ok || D[i+1].Sleep == nil {
			continue
		}
		if m >= lateHour*60 {
			late = append(late, D[i+1].Sleep)
		} else {
			early = append(early, D[i+1].Sleep)
		}
	}
	if len(late) == 0 {
		return nil
	}
	if len(late) < lateNeed || len(early) < lateNeed {
		return []string{fmt.Sprintf("Späte Trainings: erst %d Abende mit Training ab %d Uhr und %d mit früherem. Nötig sind je %d.", len(late), lateHour, len(early), lateNeed)}
	}
	var out []string
	for _, c := range []struct {
		name, up, down, unit string
		least                float64
		get                  func(*Sleep) *float64
	}{
		{"bist du", "später eingeschlafen", "früher eingeschlafen", "Min.", 15, func(s *Sleep) *float64 { return ptr(float64(bedtime(s))) }},
		{"war deine Schlafeffizienz", "höher", "niedriger", "Prozentpunkte", 3, func(s *Sleep) *float64 {
			if s.EffPct == nil {
				return nil
			}
			return ptr(float64(*s.EffPct))
		}},
		{"war deine HRV", "höher", "niedriger", "ms", 2, func(s *Sleep) *float64 { return s.HRV }},
	} {
		var a, b []float64
		for _, s := range early {
			if v := c.get(s); v != nil {
				a = append(a, *v)
			}
		}
		for _, s := range late {
			if v := c.get(s); v != nil {
				b = append(b, *v)
			}
		}
		if len(a) < lateNeed || len(b) < lateNeed {
			continue
		}
		if diff, clear := compare(a, b, c.least); clear {
			dir := c.up
			if diff < 0 {
				dir, diff = c.down, -diff
			}
			if c.unit == "Min." {
				out = append(out, fmt.Sprintf("Nach Trainings ab %d Uhr %s im Schnitt %s %s als nach früheren (%d und %d Abende verglichen).", lateHour, c.name, hm(int(diff+0.5)), dir, len(b), len(a)))
			} else {
				out = append(out, fmt.Sprintf("Nach Trainings ab %d Uhr %s im Schnitt um %.0f %s %s als nach früheren (%d und %d Abende verglichen).", lateHour, c.name, diff, c.unit, dir, len(b), len(a)))
			}
		}
	}
	if len(out) == 0 {
		out = append(out, fmt.Sprintf("Trainings ab %d Uhr: kein klarer Unterschied bei Einschlafzeit, Schlafeffizienz und HRV gegenüber früheren (%d und %d Abende verglichen).", lateHour, len(late), len(early)))
	}
	sort.Strings(out)
	return out
}
