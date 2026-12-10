package main

import (
	"fmt"
	"sort"
	"time"
)

// Aufstehziel: Statt von heute auf morgen auf die Zielzeit zu springen, gilt
// eine Etappe 15 Minuten vor der üblichen Aufwachzeit der letzten 7 Nächte.
// Wer sie an den meisten Morgen schafft, verschiebt damit den Median und
// bekommt die nächste Etappe. Ausgeschlafene Tage schieben sie wieder zurück.

const (
	wakeStepMin = 15 // Etappengröße
	wakeSlack   = 10 // Toleranz: bis 10 Minuten nach der Zielzeit gilt als geschafft
	fallAsleep  = 20 // Minuten zum Einschlafen, wie bei der Abendempfehlung
	lowEff      = 85 // Schlafeffizienz darunter: zu lange wach im Bett
)

type SleepPlan struct {
	WakeGoal     string `json:"wake_goal"`      // Zielzeit, z. B. "05:00"; leer = kein Ziel
	WakeStep     string `json:"wake_step"`      // aktuelle Etappe; leer = zu wenig Nächte
	UsualWake    string `json:"usual_wake"`     // Median der letzten 7 Nächte
	LightsOut    string `json:"lights_out"`     // Licht aus für Etappe und Schlafziel
	Reached      bool   `json:"reached"`        // übliche Aufwachzeit liegt am Ziel
	Hits         int    `json:"hits"`           // Morgen der letzten 7 Nächte bis Ziel + 10 min
	Nights       int    `json:"nights"`         // erfasste Nächte der letzten 7
	WakeSpread   *int   `json:"wake_spread"`    // Streuung der Aufwachzeit (min), ab 4 Nächten
	WeekendShift *int   `json:"weekend_shift"`  // Wochenende später als Werktage (min), 28 Tage
	Efficiency   *int   `json:"efficiency_pct"` // Ø Anteil Schlaf an der Zeit im Bett, 7 Nächte
	Text         string `json:"text"`
	step         int
}

func clock(m int) string { m = (m%1440 + 1440) % 1440; return fmt.Sprintf("%d:%02d", m/60, m%60) }

// wakeMin: Aufwachzeit in Minuten nach Mitternacht, als Ortszeit der Uhr.
func wakeMin(s *Sleep) int { return s.t1.Hour()*60 + s.t1.Minute() }

func medianInt(v []int) int {
	w := append([]int(nil), v...)
	sort.Ints(w)
	if len(w)%2 == 1 {
		return w[len(w)/2]
	}
	return (w[len(w)/2-1] + w[len(w)/2]) / 2
}

// lightsOut: wann das Licht ausgehen sollte, abgerundet auf 15 Minuten.
func lightsOut(wake, goal int) int {
	b := ((wake-goal-fallAsleep)%1440 + 1440) % 1440
	return b / 15 * 15
}

func sleepPlan(D []Day, goal, wakeGoal int) *SleepPlan {
	p := &SleepPlan{step: -1}
	n := len(D)
	var wakes []int
	var eff []int
	for i := max(0, n-7); i < n; i++ {
		s := D[i].Sleep
		if s == nil {
			continue
		}
		wakes = append(wakes, wakeMin(s))
		if s.EffPct != nil {
			eff = append(eff, *s.EffPct)
		}
		if wakeGoal >= 0 && wakeMin(s) <= wakeGoal+wakeSlack {
			p.Hits++
		}
	}
	p.Nights = len(wakes)
	if len(eff) >= 3 {
		p.Efficiency = ptr(avg(eff))
	}
	if len(wakes) >= 4 {
		w := append([]int(nil), wakes...)
		sort.Ints(w)
		p.WakeSpread = ptr(w[len(w)-1] - w[0])
	}
	var we, wd []int
	for i := max(0, n-28); i < n; i++ {
		if D[i].Sleep == nil {
			continue
		}
		t, err := time.Parse(iso, D[i].Date)
		if err != nil {
			continue
		}
		if t.Weekday() == time.Saturday || t.Weekday() == time.Sunday {
			we = append(we, wakeMin(D[i].Sleep))
		} else {
			wd = append(wd, wakeMin(D[i].Sleep))
		}
	}
	if len(we) >= 2 && len(wd) >= 4 {
		p.WeekendShift = ptr(medianInt(we) - medianInt(wd))
	}
	if len(wakes) >= 3 {
		p.UsualWake = clock(medianInt(wakes))
	}
	if wakeGoal < 0 {
		return p
	}
	p.WakeGoal = clock(wakeGoal)
	if len(wakes) < 3 {
		p.Text = fmt.Sprintf("Ziel %s Uhr. Ab 3 erfassten Nächten schlägt Tagesform Etappen vor.", p.WakeGoal)
		return p
	}
	usual := medianInt(wakes)
	if usual <= wakeGoal+wakeSlack {
		p.Reached, p.step = true, wakeGoal
		p.Text = fmt.Sprintf("Du stehst üblicherweise schon gegen %s Uhr auf. Halte die Zeit, auch am Wochenende.", p.UsualWake)
	} else {
		p.step = (usual - wakeStepMin) / 5 * 5
		if p.step < wakeGoal+wakeStepMin { // keine Mini-Etappe kurz vor dem Ziel
			p.step = wakeGoal
		}
		p.Text = fmt.Sprintf("Üblich ist gerade %s Uhr. Nächste Etappe: %s Uhr. Schaffst du sie an den meisten Morgen, rückt die nächste 15 Minuten näher an %s Uhr.", p.UsualWake, clock(p.step), p.WakeGoal)
		if p.step == wakeGoal {
			p.Text = fmt.Sprintf("Üblich ist gerade %s Uhr. Jetzt ist das Ziel selbst dran: %s Uhr.", p.UsualWake, p.WakeGoal)
		}
	}
	p.WakeStep, p.LightsOut = clock(p.step), clock(lightsOut(p.step, goal))
	return p
}
