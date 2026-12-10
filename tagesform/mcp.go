package main

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
)

// Nur lesende MCP-Schnittstelle (Streamable HTTP, JSON-Antworten). Das Token
// legt die Person fest; es gibt bewusst keinen Parameter für andere Nutzer.

type rpcMsg struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

var mcpTools = []map[string]any{
	tool("empfehlung", "Empfehlung für heute, Wochenplan, Rückblick und beobachtete Zusammenhänge in Alltagssprache, mit Gründen und Sicherheit. Bei Fragen nach Training, Pause, Woche oder Tagesform immer zuerst aufrufen. Der Parameter tage hat hier keine Wirkung."),
	tool("gesundheit_ueberblick", "Überblick mit Datenstand, persönlichen Vergleichswerten und Hinweisen zur Datenqualität. Immer zuerst aufrufen."),
	tool("schlaf", "Nächte mit Schlafdauer (ohne Wachzeit), Phasen, HRV und Puls im Schlaf."),
	tool("erholung", "Suunto-Balance am Morgen je Tag sowie letzter belastbarer Wert. null heißt: keine belastbare Messung."),
	tool("aktivitaet", "Schritte und Tragezeit je Tag. complete=false heißt: Uhr unter 10 Stunden getragen, Schritte sind unvollständig."),
	tool("uebungen", "Selbst gezählte Klimmzüge, Liegestütze und Kniebeugen je Tag. Fehlender Tag heißt: nichts eingetragen."),
	tool("training", "Workouts, Wochenbelastung (TSS) und gleitende Belastung."),
}

func tool(name, desc string) map[string]any {
	return map[string]any{"name": name, "description": desc,
		"inputSchema": map[string]any{"type": "object", "additionalProperties": false, "properties": map[string]any{
			"tage": map[string]any{"type": "integer", "minimum": 1, "maximum": 180, "default": 30, "description": "Zeitraum rückwirkend ab heute"}}},
		"annotations": map[string]any{"readOnlyHint": true, "destructiveHint": false, "openWorldHint": false}}
}

func (a *app) mcpUser(r *http.Request) int64 {
	t, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return 0
	}
	var id, uid int64
	if a.db.QueryRow(`SELECT id,user_id FROM mcp_tokens WHERE hash=?`, hashToken(strings.TrimSpace(t))).Scan(&id, &uid) != nil {
		return 0
	}
	_, _ = a.db.Exec(`UPDATE mcp_tokens SET last_used=? WHERE id=?`, time.Now().Unix(), id)
	return uid
}

func (a *app) mcp(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != "" { // Browser haben hier nichts zu suchen (DNS-Rebinding)
		fail(w, 403, "Browserzugriff nicht erlaubt")
		return
	}
	uid := a.mcpUser(r)
	if uid == 0 {
		w.Header().Set("WWW-Authenticate", "Bearer")
		fail(w, 401, "unauthorized")
		return
	}
	if r.Method != "POST" {
		w.Header().Set("Allow", "POST")
		fail(w, 405, "method not allowed")
		return
	}
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	var m rpcMsg
	if err != nil || json.Unmarshal(b, &m) != nil || m.Method == "" {
		reply(w, 400, map[string]any{"jsonrpc": "2.0", "id": nil, "error": map[string]any{"code": -32700, "message": "Parse error"}})
		return
	}
	if len(m.ID) == 0 {
		w.WriteHeader(202)
		return
	}
	res, code, msg := a.mcpCall(uid, m)
	out := map[string]any{"jsonrpc": "2.0", "id": m.ID}
	if code != 0 {
		out["error"] = map[string]any{"code": code, "message": msg}
	} else {
		out["result"] = res
	}
	reply(w, 200, out)
}

func (a *app) mcpCall(uid int64, m rpcMsg) (any, int, string) {
	switch m.Method {
	case "initialize":
		var p struct {
			V string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(m.Params, &p)
		v := "2025-06-18"
		if p.V == "2025-03-26" || p.V == "2024-11-05" {
			v = p.V
		}
		return map[string]any{"protocolVersion": v, "capabilities": map[string]any{"tools": map[string]any{}},
			"serverInfo":   map[string]any{"name": "tagesform", "version": version},
			"instructions": "Eigene Suunto-Gesundheitsdaten, nur lesend. Fehlende Werte (null) nicht schätzen. Datenalter und Zahl der erfassten Nächte immer mitnennen. Keine Diagnosen stellen. Trainingsempfehlungen nur aus dem Werkzeug empfehlung übernehmen, samt Sicherheit und Gründen; keine eigenen oder strengeren erfinden. Alltagssprache statt TSS verwenden. Bei group=jugend keine Leistungs-, Kalorien- oder Gewichtsziele nennen."}, 0, ""
	case "ping":
		return map[string]any{}, 0, ""
	case "tools/list":
		return map[string]any{"tools": mcpTools}, 0, ""
	case "tools/call":
		var p struct {
			Name string `json:"name"`
			Args struct {
				Tage *int `json:"tage"`
			} `json:"arguments"`
		}
		if json.Unmarshal(m.Params, &p) != nil {
			return nil, -32602, "Invalid params"
		}
		if p.Name == "empfehlung" {
			v, err := a.advice(uid)
			if err != nil {
				return nil, -32603, "Auswertung fehlgeschlagen"
			}
			j, _ := json.Marshal(v)
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": string(j)}}, "isError": false}, 0, ""
		}
		d := 30
		if p.Args.Tage != nil {
			d = min(max(*p.Args.Tage, 1), 180)
		}
		rep, err := buildReport(a.db, uid, d, a.now(), a.loc)
		if err != nil {
			return nil, -32603, "Auswertung fehlgeschlagen"
		}
		v := a.mcpView(uid, p.Name, rep)
		if v == nil {
			return nil, -32602, "Unknown tool"
		}
		j, _ := json.Marshal(v)
		return map[string]any{"content": []any{map[string]any{"type": "text", "text": string(j)}}, "isError": false}, 0, ""
	}
	return nil, -32601, "Method not found"
}

func (a *app) mcpView(uid int64, name string, r *Report) map[string]any {
	out := map[string]any{"von": r.From, "bis": r.To, "letzte_uhrdaten": r.LastData, "datenalter_stunden": r.DataAgeHours}
	list := []map[string]any{}
	switch name {
	case "gesundheit_ueberblick":
		out["hinweise"], out["hrv_ms"], out["puls_im_schlaf_bpm"], out["abruf"] = r.Notes, r.HRV, r.SleepHR, a.syncInfo(uid)
		out["abruf_gestoert"] = a.alarm(uid, a.now())
		out["erfasste_naechte"], out["vollstaendige_tage"], out["tage"] = r.SleepNights, r.CompleteDays, len(r.Days)
		out["erholung_aktuell_prozent"], out["erholung_gemessen_um"], out["tage_seit_training"] = r.RecoveryNow, r.RecoveryNowAt, r.DaysSinceTrain
		return out
	case "schlaf":
		for _, d := range r.Days {
			if d.Sleep != nil || d.NapMin > 0 {
				list = append(list, map[string]any{"aufwachtag": d.Date, "nacht": d.Sleep, "nickerchen_min": d.NapMin})
			}
		}
		out["naechte"], out["erfasst"], out["von_tagen"] = list, r.SleepNights, len(r.Days)
	case "erholung":
		for _, d := range r.Days {
			if d.RecoveryMorning != nil {
				list = append(list, map[string]any{"tag": d.Date, "morgens_prozent": *d.RecoveryMorning})
			}
		}
		out["tage"], out["aktuell_prozent"], out["gemessen_um"], out["hrv_ms"] = list, r.RecoveryNow, r.RecoveryNowAt, r.HRV
	case "aktivitaet":
		for _, d := range r.Days {
			list = append(list, map[string]any{"tag": d.Date, "schritte": d.Steps, "tragezeit_h": d.WearHours, "ausgeschlossen_h": d.OffHours, "complete": d.Complete})
		}
		out["tage"] = list
	case "uebungen":
		for _, d := range r.Days {
			if len(d.Reps) > 0 {
				list = append(list, map[string]any{"tag": d.Date, "wiederholungen": d.Reps})
			}
		}
		out["tage"] = list
	case "training":
		out["workouts"], out["wochen"], out["belastung_42t"], out["belastung_7t"], out["ohne_tss"] = r.Workouts, r.Weeks, r.Fitness, r.Fatigue, r.WorkoutsNoTSS
	default:
		return nil
	}
	return out
}
