/**
 * Rotas para Dias Letivos
 * © 2025 Wander Pires Silva Coelho
 *
 * SEGURANÇA (multi-tenant): a escola é SEMPRE derivada do token de login
 * (req.user.schoolId || req.user.id). O parâmetro :schoolId da URL e o
 * schoolId do corpo são ignorados — impedindo que uma escola leia ou
 * altere o calendário de outra.
 */

import express, { Response } from 'express';
import SchoolDay, { ISchoolDay } from '../models/SchoolDay';
import Schedule from '../models/Schedule';
import { auth, AuthRequest } from '../middleware/auth';

const router = express.Router();

function tenantSchoolId(req: AuthRequest): string {
  return String(req.user!.schoolId || req.user!.id);
}

// Valida e normaliza o horário especial do dia (aulas reduzidas).
// Retorna { value } (ou undefined p/ limpar) ou { error } com mensagem.
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
function parseSpecialSchedule(input: any, userName: string):
  { value?: any; clear?: boolean; error?: string } {
  if (input === undefined) return {};
  if (input === null || input === '' || input?.enabled === false) return { clear: true };
  const reason = String(input.reason || '').trim();
  if (reason.length < 5) {
    return { error: 'Informe a justificativa da mudança de horário (mínimo 5 caracteres).' };
  }
  const periods = Array.isArray(input.periods) ? input.periods : [];
  const normalized: any[] = [];
  for (const p of periods) {
    const period = Number(p.period);
    const canceled = Boolean(p.canceled);
    const startTime = String(p.startTime || '').trim();
    const endTime = String(p.endTime || '').trim();
    if (!Number.isFinite(period) || period <= 0) continue;
    if (!canceled) {
      if (!TIME_PATTERN.test(startTime) || !TIME_PATTERN.test(endTime)) {
        return { error: `Horário inválido no período ${period}. Use o formato HH:MM.` };
      }
      if (startTime >= endTime) {
        return { error: `No período ${period}, o início deve ser antes do fim.` };
      }
    }
    normalized.push({ period, startTime: canceled ? '00:00' : startTime, endTime: canceled ? '00:00' : endTime, canceled });
  }
  const schoolOpenTime = String(input.schoolOpenTime || '').trim();
  const schoolCloseTime = String(input.schoolCloseTime || '').trim();
  if (schoolOpenTime && !TIME_PATTERN.test(schoolOpenTime)) return { error: 'Horário de abertura inválido.' };
  if (schoolCloseTime && !TIME_PATTERN.test(schoolCloseTime)) return { error: 'Horário de fechamento inválido.' };
  if (normalized.length === 0 && !schoolOpenTime && !schoolCloseTime) {
    return { error: 'Defina os horários das aulas afetadas ou o funcionamento da escola no dia.' };
  }
  return {
    value: {
      reason,
      periods: normalized,
      schoolOpenTime,
      schoolCloseTime,
      createdByName: userName || '',
    },
  };
}

// GET /api/schooldays/school/:schoolId - Obter todos os dias letivos da escola logada
// (o :schoolId da URL é ignorado por segurança)
router.get('/school/:schoolId', auth, async (req: AuthRequest, res: Response) => {
  try {
    const schoolId = tenantSchoolId(req);
    const { startDate, endDate } = req.query;

    let query: any = { schoolId };

    if (startDate && endDate) {
      query.date = {
        $gte: new Date(startDate as string),
        $lte: new Date(endDate as string)
      };
    }

    const schoolDays = await SchoolDay.find(query).sort({ date: 1 });

    // Popular os schedules
    const schoolDaysWithSchedules = await Promise.all(
      schoolDays.map(async (day) => {
        const dayObj = day.toObject();
        if (dayObj.scheduleId) {
          const schedule = await Schedule.findById(dayObj.scheduleId);
          return {
            ...dayObj,
            id: dayObj._id.toString(),
            date: dayObj.date.toISOString().split('T')[0],
            schedule: schedule ? { id: schedule._id.toString(), name: schedule.name } : null
          };
        }
        return {
          ...dayObj,
          id: dayObj._id.toString(),
          date: dayObj.date.toISOString().split('T')[0]
        };
      })
    );

    res.json({ data: schoolDaysWithSchedules });
  } catch (error: any) {
    console.error('Erro ao buscar dias letivos:', error);
    res.status(500).json({ message: 'Erro ao buscar dias letivos', error: error.message });
  }
});

// GET /api/schooldays/school/:schoolId/statistics - Obter estatísticas da escola logada
router.get('/school/:schoolId/statistics', auth, async (req: AuthRequest, res: Response) => {
  try {
    const schoolId = tenantSchoolId(req);
    const { startDate, endDate } = req.query;

    let query: any = { schoolId };

    if (startDate && endDate) {
      query.date = {
        $gte: new Date(startDate as string),
        $lte: new Date(endDate as string)
      };
    }

    const schoolDays = await SchoolDay.find(query);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const regularDays = schoolDays.filter((d) => d.dayType === 'regular').length;
    const saturdayDays = schoolDays.filter((d) => d.dayType === 'saturday').length;
    const totalLetivos = regularDays + saturdayDays;
    const completedDays = schoolDays.filter((d) => d.isCompleted && (d.dayType === 'regular' || d.dayType === 'saturday')).length;
    // Dias faltantes = dias letivos futuros (a partir de hoje) ainda não cumpridos
    const remainingDays = schoolDays.filter((d) => {
      const dayDate = new Date(d.date);
      dayDate.setHours(0, 0, 0, 0);
      return (d.dayType === 'regular' || d.dayType === 'saturday') && dayDate >= today && !d.isCompleted;
    }).length;
    const completionRate = totalLetivos > 0 ? Math.round((completedDays / totalLetivos) * 100) : 0;

    const statistics = {
      totalDays: totalLetivos,
      completedDays,
      remainingDays,
      regularDays,
      saturdayDays,
      holidays: schoolDays.filter((d) => d.dayType === 'holiday').length,
      recessDays: schoolDays.filter((d) => d.dayType === 'recess').length,
      completionRate
    };

    res.json({ data: statistics });
  } catch (error: any) {
    console.error('Erro ao buscar estatísticas:', error);
    res.status(500).json({ message: 'Erro ao buscar estatísticas', error: error.message });
  }
});

// GET /api/schooldays/:id - Obter um dia letivo específico (apenas da escola logada)
router.get('/:id', auth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const schoolDay = await SchoolDay.findOne({ _id: id, schoolId: tenantSchoolId(req) });

    if (!schoolDay) {
      return res.status(404).json({ message: 'Dia letivo não encontrado' });
    }

    const dayObj = schoolDay.toObject();
    let schedule = null;

    if (dayObj.scheduleId) {
      schedule = await Schedule.findById(dayObj.scheduleId);
    }

    res.json({
      data: {
        ...dayObj,
        id: dayObj._id.toString(),
        date: dayObj.date.toISOString().split('T')[0],
        schedule: schedule ? { id: schedule._id.toString(), name: schedule.name } : null
      }
    });
  } catch (error: any) {
    console.error('Erro ao buscar dia letivo:', error);
    res.status(500).json({ message: 'Erro ao buscar dia letivo', error: error.message });
  }
});

// POST /api/schooldays - Criar um novo dia letivo (sempre na escola logada)
router.post('/', auth, async (req: AuthRequest, res: Response) => {
  try {
    const { date, dayType, scheduleId, notes, followWeekday } = req.body;
    const schoolId = tenantSchoolId(req);

    // Validar dados obrigatórios
    if (!date || !dayType) {
      return res.status(400).json({ message: 'date e dayType são obrigatórios' });
    }

    // Verificar se já existe um dia letivo para esta data
    const existingDay = await SchoolDay.findOne({
      schoolId,
      date: new Date(date)
    });

    if (existingDay) {
      return res.status(400).json({ message: 'Já existe um dia letivo cadastrado para esta data' });
    }

    // Preparar dados (converter strings vazias para undefined)
    const schoolDayData: any = {
      schoolId,
      date: new Date(date),
      dayType,
      isCompleted: false
    };

    // Adicionar campos opcionais apenas se tiverem valor
    if (scheduleId && scheduleId.trim() !== '') {
      schoolDayData.scheduleId = scheduleId;
    }
    if (notes && notes.trim() !== '') {
      schoolDayData.notes = notes;
    }
    if (followWeekday && followWeekday.trim() !== '') {
      schoolDayData.followWeekday = followWeekday;
    }
    const specialParsed = parseSpecialSchedule(req.body.specialSchedule, String((req.user as any)?.name || (req.user as any)?.email || ''));
    if (specialParsed.error) {
      return res.status(400).json({ message: specialParsed.error });
    }
    if (specialParsed.value) {
      schoolDayData.specialSchedule = specialParsed.value;
    }

    const schoolDay = new SchoolDay(schoolDayData);

    await schoolDay.save();

    const dayObj = schoolDay.toObject();
    res.status(201).json({
      data: {
        ...dayObj,
        id: dayObj._id.toString(),
        date: dayObj.date.toISOString().split('T')[0]
      }
    });
  } catch (error: any) {
    console.error('Erro ao criar dia letivo:', error);
    res.status(500).json({
      message: 'Erro ao criar dia letivo',
      error: error.message,
      details: error.errors ? Object.keys(error.errors).map(key => ({
        field: key,
        message: error.errors[key].message
      })) : undefined
    });
  }
});

// POST /api/schooldays/bulk - Criar múltiplos dias letivos (sempre na escola logada)
router.post('/bulk', auth, async (req: AuthRequest, res: Response) => {
  try {
    const { days } = req.body;
    const schoolId = tenantSchoolId(req);

    if (!Array.isArray(days)) {
      return res.status(400).json({ message: 'days deve ser uma lista' });
    }

    const schoolDays = await Promise.all(
      days.map(async (day: any) => {
        const existingDay = await SchoolDay.findOne({
          schoolId,
          date: new Date(day.date)
        });

        if (existingDay) {
          return null;
        }

        return new SchoolDay({
          schoolId,
          date: new Date(day.date),
          dayType: day.dayType,
          scheduleId: day.scheduleId || undefined,
          notes: day.notes || undefined,
          followWeekday: day.followWeekday || undefined,
          isCompleted: false
        });
      })
    );

    const validDays = schoolDays.filter((d) => d !== null);
    await SchoolDay.insertMany(validDays);

    res.status(201).json({
      message: `${validDays.length} dias letivos criados com sucesso`,
      data: validDays
    });
  } catch (error: any) {
    console.error('Erro ao criar dias letivos em massa:', error);
    res.status(500).json({ message: 'Erro ao criar dias letivos em massa', error: error.message });
  }
});

// POST /api/schooldays/special-schedule/apply-range - Aplicar o mesmo horário
// especial a vários dias de uma vez (sempre na escola logada).
// Regras: domingos são pulados; feriados e recessos cadastrados são pulados;
// sábados só recebem o horário se já estiverem cadastrados como letivos;
// dias letivos ainda não cadastrados são criados como "regular".
router.post('/special-schedule/apply-range', auth, async (req: AuthRequest, res: Response) => {
  try {
    const schoolId = tenantSchoolId(req);
    const { startDate, endDate, scheduleId } = req.body;

    if (!startDate || !endDate) {
      return res.status(400).json({ message: 'startDate e endDate são obrigatórios.' });
    }
    const start = new Date(`${startDate}T00:00:00.000Z`);
    const end = new Date(`${endDate}T00:00:00.000Z`);
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end < start) {
      return res.status(400).json({ message: 'Período inválido: a data final deve ser igual ou posterior à inicial.' });
    }
    const DAY_MS = 24 * 60 * 60 * 1000;
    const totalDays = Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;
    if (totalDays > 92) {
      return res.status(400).json({ message: 'O período máximo para aplicar o horário especial é de 92 dias.' });
    }

    const specialParsed = parseSpecialSchedule(
      req.body.specialSchedule,
      String((req.user as any)?.name || (req.user as any)?.email || '')
    );
    if (specialParsed.error) {
      return res.status(400).json({ message: specialParsed.error });
    }
    if (!specialParsed.value) {
      return res.status(400).json({ message: 'Informe o horário especial a ser aplicado.' });
    }

    const existingDays = await SchoolDay.find({
      schoolId,
      date: { $gte: start, $lte: new Date(end.getTime() + DAY_MS - 1) }
    });
    const byDate = new Map(existingDays.map(d => [d.date.toISOString().split('T')[0], d]));

    let updated = 0;
    let created = 0;
    const skipped: string[] = [];

    for (let t = start.getTime(); t <= end.getTime(); t += DAY_MS) {
      const current = new Date(t);
      const iso = current.toISOString().split('T')[0];
      const weekday = current.getUTCDay(); // 0 = domingo, 6 = sábado
      const existing = byDate.get(iso);

      if (existing) {
        if (existing.dayType === 'holiday' || existing.dayType === 'recess') {
          skipped.push(iso);
          continue;
        }
        existing.specialSchedule = specialParsed.value;
        await existing.save();
        updated++;
      } else {
        // Sem cadastro: domingo nunca é letivo; sábado só se cadastrado como letivo
        if (weekday === 0 || weekday === 6) {
          skipped.push(iso);
          continue;
        }
        await new SchoolDay({
          schoolId,
          date: current,
          dayType: 'regular',
          scheduleId: (scheduleId && String(scheduleId).trim() !== '') ? scheduleId : undefined,
          isCompleted: false,
          specialSchedule: specialParsed.value
        }).save();
        created++;
      }
    }

    res.json({
      message: `Horário especial aplicado a ${updated + created} dia(s): ${updated} já cadastrados e ${created} criados.`
        + (skipped.length ? ` ${skipped.length} dia(s) pulados (domingos, sábados não letivos, feriados ou recessos).` : ''),
      updated,
      created,
      skipped
    });
  } catch (error: any) {
    console.error('Erro ao aplicar horário especial em vários dias:', error);
    res.status(500).json({ message: 'Erro ao aplicar horário especial em vários dias', error: error.message });
  }
});

// PUT /api/schooldays/:id - Atualizar um dia letivo (apenas da escola logada)
router.put('/:id', auth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { dayType, scheduleId, notes, followWeekday, isCompleted } = req.body;

    const schoolDay = await SchoolDay.findOne({ _id: id, schoolId: tenantSchoolId(req) });

    if (!schoolDay) {
      return res.status(404).json({ message: 'Dia letivo não encontrado' });
    }

    if (dayType !== undefined) schoolDay.dayType = dayType;
    if (isCompleted !== undefined) schoolDay.isCompleted = isCompleted;

    // Tratar campos opcionais (converter strings vazias para undefined)
    if (scheduleId !== undefined) {
      schoolDay.scheduleId = (scheduleId && scheduleId.trim() !== '') ? scheduleId : undefined;
    }
    if (notes !== undefined) {
      schoolDay.notes = (notes && notes.trim() !== '') ? notes : undefined;
    }
    if (followWeekday !== undefined) {
      // null ou string vazia = limpar a troca de dia
      schoolDay.followWeekday = (followWeekday && typeof followWeekday === 'string' && followWeekday.trim() !== '') ? followWeekday as ISchoolDay['followWeekday'] : undefined;
    }

    // Não limpar followWeekday automaticamente ao trocar tipo — o usuário pode querer manter a troca em dias regulares

    const specialParsed = parseSpecialSchedule(req.body.specialSchedule, String((req.user as any)?.name || (req.user as any)?.email || ''));
    if (specialParsed.error) {
      return res.status(400).json({ message: specialParsed.error });
    }
    if (specialParsed.clear) {
      schoolDay.specialSchedule = undefined;
    } else if (specialParsed.value) {
      schoolDay.specialSchedule = specialParsed.value;
    }

    await schoolDay.save();

    const dayObj = schoolDay.toObject();
    res.json({
      data: {
        ...dayObj,
        id: dayObj._id.toString(),
        date: dayObj.date.toISOString().split('T')[0]
      }
    });
  } catch (error: any) {
    console.error('Erro ao atualizar dia letivo:', error);
    res.status(500).json({ message: 'Erro ao atualizar dia letivo', error: error.message });
  }
});

// DELETE /api/schooldays/:id - Deletar um dia letivo (apenas da escola logada)
router.delete('/:id', auth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;

    const schoolDay = await SchoolDay.findOneAndDelete({ _id: id, schoolId: tenantSchoolId(req) });

    if (!schoolDay) {
      return res.status(404).json({ message: 'Dia letivo não encontrado' });
    }

    res.json({ message: 'Dia letivo deletado com sucesso' });
  } catch (error: any) {
    console.error('Erro ao deletar dia letivo:', error);
    res.status(500).json({ message: 'Erro ao deletar dia letivo', error: error.message });
  }
});

export default router;
