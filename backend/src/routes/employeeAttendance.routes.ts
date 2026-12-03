/**
 * Sistema Criador de Horário de Aula Escolar
 * © 2025 Wander Pires Silva Coelho
 * Rotas: Ponto / Frequência de Funcionários
 */
import express from 'express';
import mongoose from 'mongoose';
import EmployeeAttendance from '../models/EmployeeAttendance';
import Employee from '../models/Employee';
import SchoolDay from '../models/SchoolDay';
import { auth, AuthRequest, stripTenantKeys } from '../middleware/auth';
import { DAY_KEYS, sanitizeDailySchedules, effectiveDaySchedule } from '../utils/workSchedule';

const router = express.Router();
const isValidId = (id: string) => mongoose.isValidObjectId(id);

// ── Helpers ──────────────────────────────────────────────────────────────────
function timeToMinutes(t: string): number {
  if (!t) return 0;
  const [h, m] = t.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function calcDerived(data: any) {
  const {
    entryTime, exitTime, expectedEntryTime, expectedExitTime,
    isPlantao, plantaoStart, plantaoEnd,
    shiftType,
    entryTime2, exitTime2, expectedEntryTime2, expectedExitTime2,
    entryTime3, exitTime3, expectedEntryTime3, expectedExitTime3,
  } = data;

  let workedMinutes = 0;
  let expectedMinutes = 0;
  let overtimeMinutes = 0;
  let earlyDepartureMinutes = 0;
  let lateArrivalMinutes = 0;

  if (isPlantao && plantaoStart && plantaoEnd) {
    workedMinutes = timeToMinutes(plantaoEnd) - timeToMinutes(plantaoStart);
  } else {
    // 1º turno
    if (entryTime && exitTime) workedMinutes += timeToMinutes(exitTime) - timeToMinutes(entryTime);
    // 2º turno (split2 ou split3)
    if ((shiftType === 'split2' || shiftType === 'split3') && entryTime2 && exitTime2) {
      workedMinutes += timeToMinutes(exitTime2) - timeToMinutes(entryTime2);
    }
    // 3º turno (split3)
    if (shiftType === 'split3' && entryTime3 && exitTime3) {
      workedMinutes += timeToMinutes(exitTime3) - timeToMinutes(entryTime3);
    }
  }

  // Minutos esperados (soma de todos os turnos ativos)
  if (expectedEntryTime && expectedExitTime) {
    expectedMinutes += timeToMinutes(expectedExitTime) - timeToMinutes(expectedEntryTime);
  }
  if ((shiftType === 'split2' || shiftType === 'split3') && expectedEntryTime2 && expectedExitTime2) {
    expectedMinutes += timeToMinutes(expectedExitTime2) - timeToMinutes(expectedEntryTime2);
  }
  if (shiftType === 'split3' && expectedEntryTime3 && expectedExitTime3) {
    expectedMinutes += timeToMinutes(expectedExitTime3) - timeToMinutes(expectedEntryTime3);
  }

  const hasActualTime = Boolean(
    entryTime || exitTime || entryTime2 || exitTime2 || entryTime3 || exitTime3 || plantaoStart || plantaoEnd
  );
  if (['present', 'remote'].includes(data.status) && !hasActualTime) {
    workedMinutes = expectedMinutes;
  }

  // Atraso baseado no 1º turno
  if (entryTime && expectedEntryTime) {
    const diff = timeToMinutes(entryTime) - timeToMinutes(expectedEntryTime);
    lateArrivalMinutes = diff > 0 ? diff : 0;
  }

  // Saída antecipada baseada no último turno ativo
  const lastExitTime = (shiftType === 'split3' && exitTime3) ? exitTime3
    : (shiftType === 'split2' && exitTime2) ? exitTime2
    : exitTime;
  const lastExpectedExitTime = (shiftType === 'split3' && expectedExitTime3) ? expectedExitTime3
    : (shiftType === 'split2' && expectedExitTime2) ? expectedExitTime2
    : expectedExitTime;

  if (lastExitTime && lastExpectedExitTime) {
    const diff = timeToMinutes(lastExpectedExitTime) - timeToMinutes(lastExitTime);
    earlyDepartureMinutes = diff > 0 ? diff : 0;
  }

  if (workedMinutes > expectedMinutes && expectedMinutes > 0) {
    overtimeMinutes = workedMinutes - expectedMinutes;
  }

  const isExcused = ['medical_leave', 'vacation', 'justified', 'holiday', 'day_off'].includes(data.status);
  const deficitMinutes = isExcused ? 0 : Math.max(0, expectedMinutes - workedMinutes);

  return { workedMinutes, expectedMinutes, overtimeMinutes, deficitMinutes, earlyDepartureMinutes, lateArrivalMinutes };
}

// ── GET / — listar registros por data ou período ──────────────────────────────
router.get('/', auth, async (req: AuthRequest, res) => {
  try {
    const schoolId = req.user!.schoolId || req.user!.id;
    const { date, startDate, endDate, employeeId, status, setor } = req.query;

    const filter: any = { schoolId };
    if (employeeId) filter.employeeId = employeeId;
    if (status) filter.status = status;
    if (setor) filter.setor = setor;

    if (date) {
      filter.date = date;
    } else if (startDate || endDate) {
      filter.date = {};
      if (startDate) filter.date.$gte = startDate;
      if (endDate) filter.date.$lte = endDate;
    }

    const records = await EmployeeAttendance.find(filter).sort({ date: -1, employeeName: 1 });
    res.json(records);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── POST /bulk — registrar ponto de múltiplos funcionários em um dia ──────────
router.post('/bulk', auth, async (req: AuthRequest, res) => {
  try {
    const schoolId = req.user!.schoolId || req.user!.id;
    const { date, records } = req.body;

    if (!date || !Array.isArray(records)) {
      return res.status(400).json({ message: 'Data e registros são obrigatórios.' });
    }

    const dayOfWeek = new Date(date + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'long' });
    const results = [];

    for (const rec of records) {
      const derived = calcDerived(rec);
      const update = {
        ...rec,
        schoolId,
        date,
        dayOfWeek,
        ...derived,
        markedById: req.user!.id,
        markedByName: (req.user as any).name || (req.user as any).schoolName || 'Administração',
        isRejected: false,
        rejectionReason: '',
        rejectedAt: null,
        rejectedById: '',
        rejectedByName: '',
      };
      const doc = await EmployeeAttendance.findOneAndUpdate(
        { schoolId, employeeId: rec.employeeId, date },
        { $set: update },
        { upsert: true, new: true, runValidators: true }
      );
      results.push(doc);
    }

    res.json({ saved: results.length, records: results });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── POST / — registrar ponto individual ──────────────────────────────────────
router.post('/', auth, async (req: AuthRequest, res) => {
  try {
    const schoolId = req.user!.schoolId || req.user!.id;
    const derived = calcDerived(req.body);
    const date = req.body.date;
    const dayOfWeek = new Date(date + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'long' });

    const doc = await EmployeeAttendance.findOneAndUpdate(
      { schoolId, employeeId: req.body.employeeId, date },
      { $set: { ...req.body, schoolId, dayOfWeek, ...derived } },
      { upsert: true, new: true, runValidators: true }
    );
    res.status(201).json(doc);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── PUT /:id — atualizar registro ─────────────────────────────────────────────
router.put('/:id', auth, async (req: AuthRequest, res) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: 'ID inválido.' });
    const schoolId = req.user!.schoolId || req.user!.id;
    const derived = calcDerived(req.body);

    const doc = await EmployeeAttendance.findOneAndUpdate(
      { _id: req.params.id, schoolId },
      { $set: { ...stripTenantKeys(req.body), ...derived } },
      { new: true, runValidators: true }
    );
    if (!doc) return res.status(404).json({ message: 'Registro não encontrado.' });
    res.json(doc);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── PUT /:id/rectify — retificação administrativa (somente role 'school') ──────
router.put('/:id/rectify', auth, async (req: AuthRequest, res) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: 'ID inválido.' });

    // Apenas administrador da escola pode retificar
    if (req.user!.role !== 'school') {
      return res.status(403).json({ message: 'Acesso negado. Somente o administrador pode retificar registros de ponto.' });
    }

    const schoolId = req.user!.schoolId || req.user!.id;
    const { entryTime, exitTime, status, reason } = req.body;

    if (!reason || !reason.trim()) {
      return res.status(400).json({ message: 'O motivo da retificação é obrigatório.' });
    }

    const doc = await EmployeeAttendance.findOne({ _id: req.params.id, schoolId });
    if (!doc) return res.status(404).json({ message: 'Registro não encontrado.' });

    // Guardar valores originais antes de alterar
    const rectEntry = {
      rectifiedBy:       req.user!.id,
      rectifiedByName:   (req.user as any).name || (req.user as any).schoolName || 'Administrador',
      rectifiedAt:       new Date(),
      reason:            reason.trim(),
      originalEntryTime: doc.entryTime,
      originalExitTime:  doc.exitTime,
      originalStatus:    doc.status,
    };

    // Atualizar campos solicitados
    if (entryTime !== undefined) doc.entryTime = entryTime;
    if (exitTime  !== undefined) doc.exitTime  = exitTime;
    if (status    !== undefined) doc.status    = status;
    doc.isRejected = false;
    doc.rejectionReason = '';
    doc.rejectedAt = undefined;
    doc.rejectedById = '';
    doc.rejectedByName = '';
    doc.markedById = req.user!.id;
    doc.markedByName = rectEntry.rectifiedByName;

    // Recalcular derivados
    const derived = calcDerived({ ...doc.toObject(), entryTime: doc.entryTime, exitTime: doc.exitTime });
    Object.assign(doc, derived);

    // Anexar histórico
    if (!doc.rectifications) (doc as any).rectifications = [];
    (doc as any).rectifications.push(rectEntry);

    await doc.save();
    res.json(doc);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── PUT /:id/reject — recusar ponto eletrônico suspeito ─────────────────────
router.put('/:id/reject', auth, async (req: AuthRequest, res) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: 'ID inválido.' });
    if (req.user!.role !== 'school') {
      return res.status(403).json({ message: 'Acesso negado. Somente o administrador pode recusar pontos.' });
    }

    const reason = String(req.body.reason || '').trim();
    if (reason.length < 10) {
      return res.status(400).json({ message: 'Informe um motivo com pelo menos 10 caracteres.' });
    }

    const schoolId = req.user!.schoolId || req.user!.id;
    const doc = await EmployeeAttendance.findOne({ _id: req.params.id, schoolId });
    if (!doc) return res.status(404).json({ message: 'Registro não encontrado.' });
    if (doc.markedById !== 'self' && !(doc.punches && doc.punches.length > 0)) {
      return res.status(400).json({ message: 'Este registro não foi realizado pelo ponto eletrônico.' });
    }
    if (doc.isRejected) {
      return res.status(409).json({ message: 'Este ponto eletrônico já foi recusado.' });
    }

    const rejectedAt = new Date();
    const rejectedByName = (req.user as any).name || (req.user as any).schoolName || 'Administrador';
    if (!doc.rejections) doc.rejections = [];
    doc.rejections.push({
      rejectedById: req.user!.id,
      rejectedByName,
      rejectedAt,
      reason,
      originalStatus: doc.status,
      originalEntryTime: doc.entryTime,
      originalExitTime: doc.exitTime,
      originalWorkedMinutes: doc.workedMinutes,
    });

    doc.isRejected = true;
    doc.rejectionReason = reason;
    doc.rejectedAt = rejectedAt;
    doc.rejectedById = req.user!.id;
    doc.rejectedByName = rejectedByName;
    doc.status = 'absent';
    doc.entryTime = '';
    doc.exitTime = '';
    doc.entryTime2 = '';
    doc.exitTime2 = '';
    doc.entryTime3 = '';
    doc.exitTime3 = '';
    doc.workedMinutes = 0;
    doc.overtimeMinutes = 0;
    doc.lateArrivalMinutes = 0;
    doc.earlyDepartureMinutes = 0;
    doc.deficitMinutes = doc.expectedMinutes || 0;
    doc.observations = `Ponto eletrônico recusado pela administração: ${reason}`;
    doc.markedById = req.user!.id;
    doc.markedByName = rejectedByName;

    await doc.save();
    res.json({ message: 'Ponto recusado e convertido em falta.', record: doc });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── DELETE /:id ───────────────────────────────────────────────────────────────
router.delete('/:id', auth, async (req: AuthRequest, res) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: 'ID inválido.' });
    const schoolId = req.user!.schoolId || req.user!.id;
    const doc = await EmployeeAttendance.findOneAndDelete({ _id: req.params.id, schoolId });
    if (!doc) return res.status(404).json({ message: 'Registro não encontrado.' });
    res.json({ message: 'Deletado com sucesso.' });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── GET /report — sumário por funcionário em período ─────────────────────────
router.get('/report', auth, async (req: AuthRequest, res) => {
  try {
    const schoolId = req.user!.schoolId || req.user!.id;
    const { startDate, endDate, employeeId } = req.query;

    const filter: any = { schoolId };
    if (employeeId) filter.employeeId = employeeId;
    if (startDate || endDate) {
      filter.date = {};
      if (startDate) filter.date.$gte = startDate;
      if (endDate) filter.date.$lte = endDate;
    }

    const records = await EmployeeAttendance.find(filter).sort({ employeeName: 1, date: 1 });

    const referenceDate = typeof endDate === 'string'
      ? endDate
      : new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(referenceDate)) {
      return res.status(400).json({ message: 'Data final inválida.' });
    }

    const reference = new Date(`${referenceDate}T12:00:00.000Z`);
    const weekStartDate = new Date(reference);
    const daysSinceMonday = (reference.getUTCDay() + 6) % 7;
    weekStartDate.setUTCDate(reference.getUTCDate() - daysSinceMonday);

    const weekStart = weekStartDate.toISOString().slice(0, 10);
    const monthStart = `${referenceDate.slice(0, 7)}-01`;
    const yearStart = `${referenceDate.slice(0, 4)}-01-01`;
    const totalsStart = [weekStart, yearStart].sort()[0];
    const totalsFilter: any = {
      schoolId,
      date: { $gte: totalsStart, $lte: referenceDate },
    };
    if (employeeId) totalsFilter.employeeId = employeeId;
    const totalsRecords = await EmployeeAttendance.find(totalsFilter)
      .select('employeeId date workedMinutes')
      .lean();

    const workedByPeriod: Record<string, {
      daily: number;
      weekly: number;
      monthly: number;
      annual: number;
    }> = {};
    for (const record of totalsRecords) {
      const totals = workedByPeriod[record.employeeId] ||= {
        daily: 0,
        weekly: 0,
        monthly: 0,
        annual: 0,
      };
      const minutes = record.workedMinutes || 0;
      if (record.date === referenceDate) totals.daily += minutes;
      if (record.date >= weekStart) totals.weekly += minutes;
      if (record.date >= monthStart) totals.monthly += minutes;
      if (record.date >= yearStart) totals.annual += minutes;
    }

    // Agrupar por funcionário
    const byEmployee: Record<string, any> = {};
    for (const r of records) {
      if (!byEmployee[r.employeeId]) {
        byEmployee[r.employeeId] = {
          employeeId: r.employeeId,
          employeeName: r.employeeName,
          cargo: r.cargo,
          setor: r.setor,
          totalDays: 0,
          presentDays: 0,
          absentDays: 0,
          partialDays: 0,
          medicalLeaveDays: 0,
          vacationDays: 0,
          justifiedDays: 0,
          dayOffDays: 0,
          totalWorkedMinutes: 0,
          totalExpectedMinutes: 0,
          totalOvertimeMinutes: 0,
          totalDeficitMinutes: 0,
          totalEarlyDepartureMinutes: 0,
          totalLateArrivalMinutes: 0,
          absenceDates: [],
          records: [],
        };
      }
      const e = byEmployee[r.employeeId];
      e.totalDays++;
      e.totalWorkedMinutes += r.workedMinutes || 0;
      e.totalExpectedMinutes += r.expectedMinutes || 0;
      e.totalOvertimeMinutes += r.overtimeMinutes || 0;
      e.totalDeficitMinutes += r.deficitMinutes ?? Math.max(0, (r.expectedMinutes || 0) - (r.workedMinutes || 0));
      e.totalEarlyDepartureMinutes += r.earlyDepartureMinutes || 0;
      e.totalLateArrivalMinutes += r.lateArrivalMinutes || 0;
      if (r.status === 'present') e.presentDays++;
      else if (r.status === 'absent') { e.absentDays++; e.absenceDates.push(r.date); }
      else if (r.status === 'partial') e.partialDays++;
      else if (r.status === 'medical_leave') e.medicalLeaveDays++;
      else if (r.status === 'vacation') e.vacationDays++;
      else if (r.status === 'justified') e.justifiedDays++;
      else if (r.status === 'day_off') e.dayOffDays++;
      e.records.push(r);
    }

    res.json(Object.values(byEmployee).map((employee: any) => {
      const totals = workedByPeriod[employee.employeeId] || {
        daily: 0,
        weekly: 0,
        monthly: 0,
        annual: 0,
      };
      return {
        ...employee,
        dailyWorkedMinutes: totals.daily,
        weeklyWorkedMinutes: totals.weekly,
        monthlyWorkedMinutes: totals.monthly,
        annualWorkedMinutes: totals.annual,
        workloadReferenceDate: referenceDate,
      };
    }));
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── GET /init-day — buscar funcionários e pré-carregar ponto do dia ───────────
router.get('/init-day', auth, async (req: AuthRequest, res) => {
  try {
    const schoolId = req.user!.schoolId || req.user!.id;
    const { date } = req.query;
    if (!date) return res.status(400).json({ message: 'Data obrigatória.' });

    const dateStart = new Date(`${date as string}T00:00:00.000Z`);
    const dateEnd = new Date(`${date as string}T23:59:59.999Z`);
    const [employees, existingRecords, schoolDay] = await Promise.all([
      Employee.find({ schoolId, isActive: true }).sort({ name: 1 }),
      EmployeeAttendance.find({ schoolId, date: date as string }),
      SchoolDay.findOne({
        schoolId,
        date: { $gte: dateStart, $lte: dateEnd },
        dayType: { $in: ['holiday', 'recess'] },
      }).lean(),
    ]);

    // Determinar o dia da semana para a data pedida
    const dateObj = new Date(date as string + 'T12:00:00');
    const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const dayKey = dayNames[dateObj.getDay()];

    const recordMap = new Map(existingRecords.map(r => [r.employeeId, r]));
    const scheduleRefreshOps: any[] = [];

    const rows = employees.map(emp => {
      const ws = (emp as any).workSchedule;
      const shiftMode = ws?.shiftMode || 'fixed';
      // Escala efetiva do dia (considera horários por dia da semana)
      const effWs = effectiveDaySchedule(ws, dayKey);
      const fixedWorkDays = effWs?.workDays || ['monday','tuesday','wednesday','thursday','friday'];
      const hasWorkTodayFixed = fixedWorkDays.includes(dayKey);
      const isRotating = Boolean(shiftMode === 'rotating' && ws?.rotatingWorkHours && ws?.rotatingCycleStart);

      // ── Snapshot do horário vigente da ficha para a data pedida ────────────
      // (usado nas linhas novas e para sincronizar registros sem ponto batido)
      let sched: any;
      let autoStatus: string;
      if (isRotating) {
        // Escala Rotativa (24×1, 36×1, 72×1)
        const cycleHours: number = ws.rotatingWorkHours;       // 24 | 36 | 72
        const restDays: number   = ws.rotatingRestDays ?? 1;   // 1 | 2 | 3
        const cycleTotalHours    = cycleHours + restDays * 24; // total do ciclo em horas
        const cycleStart         = new Date(ws.rotatingCycleStart + 'T' + (ws.rotatingEntryTime || '07:00') + ':00');
        const targetMs           = new Date(date as string + 'T12:00:00').getTime();
        const diffHours          = (targetMs - cycleStart.getTime()) / 3_600_000;
        const posInCycle         = ((diffHours % cycleTotalHours) + cycleTotalHours) % cycleTotalHours;
        const isWorkDay          = posInCycle < cycleHours;
        // Dia de plantão fica "Falta" até o ponto ser batido; folga do ciclo
        // (cadastrada na escala) é pré-marcada como "Folga"
        autoStatus = isWorkDay ? 'absent' : 'day_off';
        sched = {
          shift: 'plantao',
          shiftMode: 'rotating',
          rotatingWorkHours: cycleHours,
          rotatingRestDays: restDays,
          rotatingCycleStart: ws.rotatingCycleStart || '',
          rotatingEntryTime: ws.rotatingEntryTime || '',
          isRotatingWorkDay: isWorkDay,
          expectedEntryTime: isWorkDay ? (ws.rotatingEntryTime || '') : '',
          expectedExitTime: '',  // saída é no dia seguinte — não cabível em HH:mm simples
          toleranceMinutes: ws.toleranceMinutes ?? 10,
          workDays: [],
          shiftType: 'single',
          useDailySchedules: false,
          dailySchedules: null,
          expectedEntryTime2: '', expectedExitTime2: '',
          expectedEntryTime3: '', expectedExitTime3: '',
        };
      } else {
        // Escala Fixa (usa a escala efetiva do dia — horários por dia, se houver)
        // Em feriado/recesso não há horário previsto (não gera déficit de horas)
        const hasWorkToday = hasWorkTodayFixed && !schoolDay;
        // Dia de trabalho fica "Falta" até o ponto ser batido; folga cadastrada
        // na escala vira "Folga"; feriado/recesso do calendário vira "Feriado"
        autoStatus = schoolDay ? 'holiday' : (hasWorkTodayFixed ? 'absent' : 'day_off');
        sched = {
          shift: emp.jornadaTrabalho?.toLowerCase().includes('manhã') ? 'manha' :
                 emp.jornadaTrabalho?.toLowerCase().includes('tarde') ? 'tarde' :
                 emp.jornadaTrabalho?.toLowerCase().includes('noturno') ? 'noturno' : 'integral',
          shiftMode: 'fixed',
          expectedEntryTime: hasWorkToday && effWs?.entryTime ? effWs.entryTime : '',
          expectedExitTime:  hasWorkToday && effWs?.exitTime  ? effWs.exitTime  : '',
          toleranceMinutes: ws?.toleranceMinutes ?? 10,
          workDays: fixedWorkDays,
          useDailySchedules: Boolean(ws?.useDailySchedules),
          dailySchedules: ws?.dailySchedules || null,
          rotatingWorkHours: ws?.rotatingWorkHours,
          rotatingRestDays: ws?.rotatingRestDays,
          rotatingCycleStart: ws?.rotatingCycleStart || '',
          rotatingEntryTime: ws?.rotatingEntryTime || '',
          shiftType: (effWs as any)?.shiftType || 'single',
          expectedEntryTime2: hasWorkToday && (effWs as any)?.shift2EntryTime ? (effWs as any).shift2EntryTime : '',
          expectedExitTime2:  hasWorkToday && (effWs as any)?.shift2ExitTime  ? (effWs as any).shift2ExitTime  : '',
          expectedEntryTime3: hasWorkToday && (effWs as any)?.shift3EntryTime ? (effWs as any).shift3EntryTime : '',
          expectedExitTime3:  hasWorkToday && (effWs as any)?.shift3ExitTime  ? (effWs as any).shift3ExitTime  : '',
        };
      }

      const existing = recordMap.get(emp._id.toString());
      if (existing) {
        const hasPunch = Boolean(
          existing.entryTime || existing.exitTime
          || existing.entryTime2 || existing.exitTime2
          || existing.entryTime3 || existing.exitTime3
          || existing.plantaoStart || existing.plantaoEnd
          || existing.punches?.length
        );
        const row: any = existing.toObject();

        if (!hasPunch) {
          // Sem ponto batido: sincroniza o registro do dia com o horário vigente
          // da ficha, para edições de escala aparecerem (e persistirem) ao recarregar
          const persistable: any = {
            shift: sched.shift,
            shiftType: sched.shiftType,
            expectedEntryTime: sched.expectedEntryTime,
            expectedExitTime: sched.expectedExitTime,
            expectedEntryTime2: sched.expectedEntryTime2,
            expectedExitTime2: sched.expectedExitTime2,
            expectedEntryTime3: sched.expectedEntryTime3,
            expectedExitTime3: sched.expectedExitTime3,
          };
          // Fica "Falta" até o ponto ser batido: só ajusta status criado pelo
          // sistema; não mexe em status lançados manualmente (presente, atestado,
          // férias, Feriado/Folga marcados pelo administrador etc.)
          const autoManaged = (row.status === 'absent' || row.status === 'holiday' || row.status === 'day_off')
            && (row.markedById === 'system' || !row.markedById);
          const newStatus = autoManaged ? autoStatus : row.status;
          const changed = newStatus !== row.status
            || Object.keys(persistable).some(k => String(persistable[k] ?? '') !== String(row[k] ?? ''));
          if (changed) {
            Object.assign(row, persistable, { status: newStatus });
            const derived = calcDerived(row);
            if (isRotating) {
              derived.expectedMinutes = sched.isRotatingWorkDay ? sched.rotatingWorkHours * 60 : 0;
              if (['present', 'remote'].includes(newStatus)) derived.workedMinutes = derived.expectedMinutes;
              const isExcused = ['medical_leave', 'vacation', 'justified', 'holiday', 'day_off'].includes(newStatus);
              derived.deficitMinutes = isExcused ? 0 : Math.max(0, derived.expectedMinutes - derived.workedMinutes);
            }
            Object.assign(row, derived);
            scheduleRefreshOps.push({
              updateOne: {
                filter: { _id: existing._id, schoolId },
                update: { $set: { ...persistable, status: newStatus, ...derived } },
              },
            });
          }
        }

        // A configuração da escala sempre vem da ficha (não fica gravada no ponto),
        // para o formulário de edição e as duas telas ficarem em sincronia
        return {
          ...row,
          shiftMode: sched.shiftMode,
          workDays: sched.workDays,
          toleranceMinutes: sched.toleranceMinutes,
          useDailySchedules: sched.useDailySchedules,
          dailySchedules: sched.dailySchedules,
          rotatingWorkHours: sched.rotatingWorkHours,
          rotatingRestDays: sched.rotatingRestDays,
          rotatingCycleStart: sched.rotatingCycleStart,
          rotatingEntryTime: sched.rotatingEntryTime,
          isRotatingWorkDay: sched.isRotatingWorkDay,
        };
      }

      return {
        employeeId: emp._id.toString(),
        employeeName: emp.name,
        cargo: emp.cargo,
        setor: emp.setor,
        date,
        status: autoStatus,
        ...sched,
        entryTime: '', exitTime: '',
        entryTime2: '', exitTime2: '',
        entryTime3: '', exitTime3: '',
      };
    });

    if (scheduleRefreshOps.length > 0) {
      await EmployeeAttendance.bulkWrite(scheduleRefreshOps);
    }

    const todayBrt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if ((date as string) <= todayBrt) {
      const absentRows = rows.filter((row: any) => row.status === 'absent' && !row._id);
      if (absentRows.length > 0) {
        await EmployeeAttendance.bulkWrite(absentRows.map((row: any) => {
          const derived = calcDerived(row);
          const expectedMinutes = row.shiftMode === 'rotating'
            ? (row.isRotatingWorkDay ? (row.rotatingWorkHours || 0) * 60 : 0)
            : derived.expectedMinutes;
          return {
            updateOne: {
              filter: { schoolId, employeeId: row.employeeId, date },
              update: {
                $setOnInsert: {
                  ...row,
                  schoolId,
                  date,
                  dayOfWeek: dayKey,
                  ...derived,
                  expectedMinutes,
                  deficitMinutes: expectedMinutes,
                  markedById: 'system',
                  markedByName: 'Inicialização diária',
                  observations: 'Aguardando registro eletrônico ou lançamento manual da frequência.',
                },
              },
              upsert: true,
            },
          };
        }));
      }
    }

    res.json({ rows, date });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── PUT /update-schedule/:employeeId — salvar horário de plantão na ficha ──────
router.put('/update-schedule/:employeeId', auth, async (req: AuthRequest, res) => {
  try {
    if (!isValidId(req.params.employeeId)) return res.status(400).json({ message: 'ID inválido.' });
    const schoolId = req.user!.schoolId || req.user!.id;
    const { entryTime, exitTime, workDays, toleranceMinutes, shiftType,
             shift2EntryTime, shift2ExitTime, shift3EntryTime, shift3ExitTime,
             shiftMode, rotatingWorkHours, rotatingRestDays, rotatingCycleStart, rotatingEntryTime,
             useDailySchedules, dailySchedules } = req.body;

    // Horários diferentes por dia da semana
    const sanitizedDaily = sanitizeDailySchedules(dailySchedules);
    const dailyEnabled = Boolean(useDailySchedules) && !!sanitizedDaily;
    const dailyWorkDays = dailyEnabled
      ? DAY_KEYS.filter(d => {
          const cfg = sanitizedDaily![d];
          return cfg && !cfg.off && (cfg.shifts || []).length > 0;
        })
      : null;

    const emp = await Employee.findOneAndUpdate(
      { _id: req.params.employeeId, schoolId },
      { $set: {
        'workSchedule.shiftMode': shiftMode || 'fixed',
        'workSchedule.entryTime': entryTime || '',
        'workSchedule.exitTime': exitTime || '',
        'workSchedule.workDays': dailyWorkDays
          ?? (Array.isArray(workDays) ? workDays : ['monday','tuesday','wednesday','thursday','friday']),
        'workSchedule.toleranceMinutes': toleranceMinutes != null ? Number(toleranceMinutes) : 10,
        'workSchedule.shiftType': shiftType || 'single',
        'workSchedule.shift2EntryTime': shift2EntryTime || '',
        'workSchedule.shift2ExitTime': shift2ExitTime || '',
        'workSchedule.shift3EntryTime': shift3EntryTime || '',
        'workSchedule.shift3ExitTime': shift3ExitTime || '',
        'workSchedule.rotatingWorkHours': rotatingWorkHours ? Number(rotatingWorkHours) : undefined,
        'workSchedule.rotatingRestDays': rotatingRestDays ? Number(rotatingRestDays) : undefined,
        'workSchedule.rotatingCycleStart': rotatingCycleStart || '',
        'workSchedule.rotatingEntryTime': rotatingEntryTime || '',
        'workSchedule.useDailySchedules': dailyEnabled,
        'workSchedule.dailySchedules': dailyEnabled ? sanitizedDaily : undefined,
      }},
      { new: true }
    );
    if (!emp) return res.status(404).json({ message: 'Funcionário não encontrado.' });
    res.json({ message: 'Horário de plantão salvo com sucesso.', workSchedule: (emp as any).workSchedule });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── GET /report-late — registros com atraso no período ───────────────────────
router.get('/report-late', auth, async (req: AuthRequest, res) => {
  try {
    const schoolId = req.user!.schoolId || req.user!.id;
    const { startDate, endDate } = req.query;
    const filter: any = { schoolId, lateArrivalMinutes: { $gt: 0 } };
    if (startDate || endDate) {
      filter.date = {};
      if (startDate) filter.date.$gte = startDate;
      if (endDate)   filter.date.$lte = endDate;
    }
    const records = await EmployeeAttendance.find(filter).sort({ date: -1, employeeName: 1 });
    res.json(records);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// ── POST /mark-notification — marcar notificação como gerada ──────────────────
router.post('/mark-notification', auth, async (req: AuthRequest, res) => {
  try {
    const schoolId = req.user!.schoolId || req.user!.id;
    const { ids } = req.body;
    if (!Array.isArray(ids)) return res.status(400).json({ message: 'IDs obrigatórios.' });

    await EmployeeAttendance.updateMany(
      { _id: { $in: ids }, schoolId },
      { $set: { notificationGenerated: true, notificationDate: new Date() } }
    );
    res.json({ updated: ids.length });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

export default router;
