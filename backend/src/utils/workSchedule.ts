/**
 * Sistema Criador de Horário de Aula Escolar
 * © 2025 Wander Pires Silva Coelho
 * Util: escala de trabalho efetiva por dia da semana
 *
 * Quando o funcionário usa "horários por dia da semana" (useDailySchedules),
 * esta função converte a configuração do dia em questão para o formato plano
 * (entryTime/exitTime/shift2.../shiftType) que o restante do ponto já entende.
 * Dias sem turnos cadastrados (ou marcados como folga) ficam fora de workDays,
 * portanto são tratados como dia extra/folga pelo ponto.
 */

export const DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export interface DailyShift { entry: string; exit: string }
export interface DailyScheduleConfig { off?: boolean; shifts?: DailyShift[] }

export function effectiveDaySchedule(ws: any, dayKey: string): any {
  if (!ws) return ws;
  if (typeof ws.toObject === 'function') ws = ws.toObject();
  if (ws.shiftMode === 'rotating' || !ws.useDailySchedules || !ws.dailySchedules) return ws;

  const daily: Record<string, DailyScheduleConfig> = ws.dailySchedules || {};
  const hasShifts = (cfg?: DailyScheduleConfig) =>
    !!cfg && !cfg.off && (cfg.shifts || []).some(s => s?.entry && s?.exit);

  const workDays = DAY_KEYS.filter(d => hasShifts(daily[d]));
  const cfg = daily[dayKey];
  const shifts = (hasShifts(cfg) ? (cfg!.shifts || []) : [])
    .filter(s => s?.entry && s?.exit)
    .slice(0, 3);

  return {
    ...ws,
    workDays,
    entryTime: shifts[0]?.entry || '',
    exitTime: shifts[0]?.exit || '',
    shift2EntryTime: shifts[1]?.entry || '',
    shift2ExitTime: shifts[1]?.exit || '',
    shift3EntryTime: shifts[2]?.entry || '',
    shift3ExitTime: shifts[2]?.exit || '',
    shiftType: shifts.length >= 3 ? 'split3' : shifts.length === 2 ? 'split2' : 'single',
  };
}

// Sanitiza o objeto dailySchedules vindo do frontend
export function sanitizeDailySchedules(input: any): Record<string, DailyScheduleConfig> | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const result: Record<string, DailyScheduleConfig> = {};
  for (const day of DAY_KEYS) {
    const cfg = input[day];
    if (!cfg || typeof cfg !== 'object') continue;
    const shifts = Array.isArray(cfg.shifts)
      ? cfg.shifts
          .filter((s: any) => s && typeof s.entry === 'string' && typeof s.exit === 'string' && s.entry && s.exit)
          .slice(0, 3)
          .map((s: any) => ({ entry: s.entry, exit: s.exit }))
      : [];
    result[day] = { off: Boolean(cfg.off) || shifts.length === 0, shifts };
  }
  return result;
}