package main

import (
	"strings"
	"testing"
	"time"
)

// nights baut Tage mit Aufwachzeiten (Minuten nach Mitternacht), letzte = heute; -1 = keine Nacht.
func nights(today time.Time, wakes []int, asleep, inBed int) []Day {
	var D []Day
	for k := len(wakes) - 1; k >= 0; k-- {
		d := today.AddDate(0, 0, -k)
		x := Day{Date: d.Format(iso)}
		if w := wakes[len(wakes)-1-k]; w >= 0 {
			t1 := time.Date(d.Year(), d.Month(), d.Day(), w/60, w%60, 0, 0, d.Location())
			x.Sleep = &Sleep{AsleepMin: asleep, InBedMin: inBed, t1: t1, t0: t1.Add(-time.Duration(inBed) * time.Minute), EffPct: ptr(asleep * 100 / inBed)}
		}
		D = append(D, x)
	}
	return D
}

func TestSleepPlan(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/Berlin")
	today := time.Date(2026, 12, 10, 12, 0, 0, 0, loc) // Donnerstag
	const six30, five = 390, 300

	p := sleepPlan(nights(today, []int{six30, six30, six30, six30, six30, six30, six30}, 420, 450), 420, five)
	if p.WakeStep != "6:15" || p.UsualWake != "6:30" || p.Reached || p.LightsOut != "22:45" || p.Hits != 0 || p.Nights != 7 {
		t.Fatalf("Etappe: %+v", p)
	}
	// Nie früher als das Ziel.
	p = sleepPlan(nights(today, []int{305, 310, 300, 310, 308}, 420, 450), 420, five)
	if !p.Reached || p.WakeStep != "5:00" || p.Hits != 5 || p.LightsOut != "21:30" {
		t.Fatalf("erreicht: %+v", p)
	}
	p = sleepPlan(nights(today, []int{325, 320, 330, 320, 320}, 420, 450), 420, five)
	if p.Reached || p.WakeStep != "5:00" {
		t.Fatalf("letzte Etappe auf das Ziel begrenzt: %+v", p)
	}
	// Zu wenig Nächte: kein Vorschlag, aber Hinweis.
	p = sleepPlan(nights(today, []int{-1, -1, -1, -1, -1, six30, six30}, 420, 450), 420, five)
	if p.WakeStep != "" || p.step != -1 || !strings.Contains(p.Text, "3 erfassten") {
		t.Fatalf("zu wenig: %+v", p)
	}
	// Ohne Ziel: nur Auswertung.
	p = sleepPlan(nights(today, []int{six30, six30, six30, six30}, 360, 480), 420, -1)
	if p.WakeGoal != "" || p.WakeStep != "" || p.step != -1 || p.Efficiency == nil || *p.Efficiency != 75 || *p.WakeSpread != 0 {
		t.Fatalf("ohne Ziel: %+v", p)
	}
	// Wochenende 2 Stunden später: 4 Wochen, Sa/So 8:30.
	var w []int
	for k := 27; k >= 0; k-- {
		wd := today.AddDate(0, 0, -k).Weekday()
		if wd == time.Saturday || wd == time.Sunday {
			w = append(w, 510)
		} else {
			w = append(w, six30)
		}
	}
	p = sleepPlan(nights(today, w, 420, 450), 420, five)
	if p.WeekendShift == nil || *p.WeekendShift != 120 || *p.WakeSpread != 120 {
		t.Fatalf("Wochenende: %+v", p)
	}
}

func TestAdviceWakeGoal(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/Berlin")
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, loc)
	r := rep(now, []int{420, 420, 420, 420, 420, 420, 420}, nil) // Aufwachen 7:00
	for i := range r.Days {
		if s := r.Days[i].Sleep; s != nil {
			s.InBedMin, s.EffPct = 520, ptr(80)
		}
	}
	a := buildAdvice(r, "erwachsen", "", 420, 3, 300, false, now, loc)
	if a.SleepPlan.WakeStep != "6:45" || !strings.Contains(a.Evening, "6:45") || !strings.Contains(a.Evening, "23:15") {
		t.Fatal(a.SleepPlan, a.Evening)
	}
	if !strings.Contains(a.Focus, "wach im Bett") {
		t.Fatal("niedrige Effizienz", a.Focus)
	}
	late := time.Date(2026, 12, 10, 23, 30, 0, 0, loc)
	if a = buildAdvice(r, "erwachsen", "", 420, 3, 300, false, late, loc); !strings.Contains(a.Evening, "jetzt ins Bett") {
		t.Fatal(a.Evening)
	}
	if a = buildAdvice(r, "erwachsen", "", 420, 3, -1, false, now, loc); a.SleepPlan.WakeStep != "" || strings.Contains(a.Focus, "wach im Bett") {
		t.Fatal("ohne Ziel", a.SleepPlan, a.Focus)
	}
}
