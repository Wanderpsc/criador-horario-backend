/**
 * Horário especial do dia (aulas reduzidas / funcionamento alterado).
 * Fonte: SchoolDay.specialSchedule, cadastrado no Calendário Escolar com justificativa.
 * Aplicado no ponto de professores (horários das aulas) e de funcionários
 * (janela de funcionamento), para ninguém ser prejudicado por atraso/adiantamento
 * quando a escola muda o horário do dia.
 */
import SchoolDay, { ISpecialSchedule } from '../models/SchoolDay';

export type SpecialSchedule = ISpecialSchedule;

function toMin(t?: string): number {
  if (!t) return 0;
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

export async function getSpecialSchedule(
  schoolId: string,
  dateISO: string
): Promise<SpecialSchedule | null> {
  try {
    const day = await SchoolDay.findOne({
      schoolId,
      date: {
        $gte: new Date(`${dateISO}T00:00:00.000Z`),
        $lte: new Date(`${dateISO}T23:59:59.999Z`),
      },
      'specialSchedule.reason': { $exists: true, $ne: '' },
    }).select('specialSchedule').lean() as any;
    return day?.specialSchedule || null;
  } catch {
    return null;
  }
}

/**
 * Aplica o horário especial a uma lista de slots/aulas (por período):
 * ajusta startTime/endTime e remove períodos cancelados.
 */
export function applySpecialPeriods<T extends { period: number; startTime?: string; endTime?: string }>(
  slots: T[],
  special: SpecialSchedule | null
): T[] {
  if (!special || !special.periods || special.periods.length === 0) return slots;
  const map = new Map(special.periods.map(p => [p.period, p]));
  return slots
    .filter(slot => !map.get(slot.period)?.canceled)
    .map(slot => {
      const override = map.get(slot.period);
      return override ? { ...slot, startTime: override.startTime, endTime: override.endTime } : slot;
    });
}

/**
 * Sincroniza as aulas de um registro TeacherAttendance já criado com o horário
 * especial: aulas ainda sem ponto batido ganham os novos horários; períodos
 * cancelados viram "justified" (abonado) com a justificativa da mudança.
 * Retorna true se algo mudou.
 */
export function syncAttendanceClassesWithSpecial(
  classes: any[],
  special: SpecialSchedule | null
): boolean {
  if (!special || !special.periods || special.periods.length === 0) return false;
  const map = new Map(special.periods.map(p => [p.period, p]));
  let changed = false;
  for (const cls of classes || []) {
    const override = map.get(cls.period);
    if (!override) continue;
    if (override.canceled) {
      if (!cls.entryTime && ['pending', 'absent'].includes(cls.status) ) {
        cls.status = 'justified';
        cls.justification = `Aula cancelada — horário especial: ${special.reason}`;
        cls.markedAt = new Date();
        changed = true;
      }
      continue;
    }
    if (!cls.entryTime && cls.status !== 'present'
      && (cls.startTime !== override.startTime || cls.endTime !== override.endTime)) {
      cls.startTime = override.startTime;
      cls.endTime = override.endTime;
      changed = true;
    }
  }
  return changed;
}

/**
 * Ajusta (clampa) a escala de um funcionário à janela de funcionamento do dia
 * definida no horário especial. Retorna uma cópia rasa da escala; se não há
 * janela definida, retorna a escala original.
 */
export function applySpecialToEmployeeSchedule<T extends Record<string, any>>(
  workSchedule: T,
  special: SpecialSchedule | null
): T {
  if (!workSchedule) return workSchedule;
  const open = special?.schoolOpenTime || '';
  const close = special?.schoolCloseTime || '';
  if (!open && !close) return workSchedule;

  const adjusted: any = { ...workSchedule };
  const clampShift = (entryKey: string, exitKey: string) => {
    const entry = adjusted[entryKey];
    const exit = adjusted[exitKey];
    if (!entry || !exit) return;
    let newEntry = open && toMin(entry) < toMin(open) ? open : entry;
    let newExit = close && toMin(exit) > toMin(close) ? close : exit;
    if (toMin(newEntry) >= toMin(newExit)) {
      // Turno totalmente fora do funcionamento do dia: zera (sem jornada)
      newEntry = newExit;
    }
    adjusted[entryKey] = newEntry;
    adjusted[exitKey] = newExit;
  };
  clampShift('entryTime', 'exitTime');
  clampShift('shift2EntryTime', 'shift2ExitTime');
  clampShift('shift3EntryTime', 'shift3ExitTime');
  return adjusted as T;
}
