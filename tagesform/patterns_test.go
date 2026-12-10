package main

import (
	"strings"
	"testing"
	"time"
)

func TestFeelPattern(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/Berlin")
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, loc)
	// 30 Nächte: abwechselnd 7 h 30 und 5 h 30
	var nights []int
	for i := 0; i < 30; i++ {
		nights = append(nights, []int{450, 330}[i%2])
	}
	D := rep(now, nights, nil).Days
	if s := feelPattern(D, map[string]string{}, 420); !strings.Contains(s, "Trag morgens") {
		t.Fatal(s)
	}
	feels := map[string]string{}
	for _, d := range D {
		if d.Sleep == nil {
			continue
		}
		if d.Sleep.AsleepMin >= 420 {
			feels[d.Date] = "fit"
		} else {
			feels[d.Date] = "muede"
		}
	}
	if s := feelPattern(D, feels, 420); !strings.Contains(s, "an 15 von 15 Tagen fit, nach kürzeren an 0 von 15") {
		t.Fatal(s)
	}
	few := map[string]string{D[len(D)-1].Date: "fit", D[len(D)-2].Date: "krank"}
	if s := feelPattern(D, few, 420); !strings.Contains(s, "erst 0 Morgen-Checks") && !strings.Contains(s, "erst 1 Morgen-Checks") {
		t.Fatal(s)
	}
	for k := range feels {
		feels[k] = "normal"
	}
	if s := feelPattern(D, feels, 420); !strings.Contains(s, "kein klarer Unterschied") {
		t.Fatal(s)
	}
}

func TestLatePatterns(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/Berlin")
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, loc)
	nights := make([]int, 40)
	for i := range nights {
		nights[i] = 420
	}
	r := rep(now, nights, nil)
	D := r.Days
	var ws []Workout
	for i := len(D) - 40; i+1 < len(D); i += 2 {
		d, _ := time.ParseInLocation(iso, D[i].Date, loc)
		h := 17
		if (i/2)%2 == 0 {
			h = 20
			// Nacht danach: eine Stunde später eingeschlafen
			s := D[i+1].Sleep
			s.t0 = s.t0.Add(time.Hour)
		}
		ws = append(ws, Workout{Date: D[i].Date, Minutes: 45, startMillis: d.Add(time.Duration(h) * time.Hour).UnixMilli()})
	}
	out := latePatterns(D, ws, trainDays(ws), loc)
	if len(out) != 1 || !strings.Contains(out[0], "1 h 00 min später eingeschlafen") {
		t.Fatal(out)
	}
	if out := latePatterns(D, ws[:3], trainDays(ws[:3]), loc); len(out) != 1 || !strings.Contains(out[0], "erst") {
		t.Fatal(out)
	}
	if out := latePatterns(D, nil, nil, loc); out != nil {
		t.Fatal(out)
	}
}
