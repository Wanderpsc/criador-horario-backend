/**
 * Rotas para Relatórios de Frequência de Professores
 * Com déficits e saldos por disciplina e turma
 * © 2025 Wander Pires Silva Coelho
 */

import express from 'express';
import { auth, AuthRequest } from '../middleware/auth';
import TeacherSubject from '../models/TeacherSubject';
import Teacher from '../models/Teacher';
import Subject from '../models/Subject';
import Class from '../models/Class';
import SchoolDay from '../models/SchoolDay';
import Schedule from '../models/Schedule';
import GeneratedTimetable from '../models/GeneratedTimetable';
import TeacherAttendance from '../models/TeacherAttendance';
import ClassPayment from '../models/ClassPayment';
import TeacherPontoLink from '../models/TeacherPontoLink';

const router = express.Router();

// Carrega apenas os horários do quadro VIGENTE da escola.
// Prioridade: activeTimetableId configurado no ponto de professores;
// senão, o scheduleId do horário gerado mais recente.
async function getActiveTimetables(schoolId: string) {
  const pontoConfig = await TeacherPontoLink.findOne({ schoolId, isActive: true })
    .select('activeTimetableId').lean() as any;
  const all = await GeneratedTimetable.find({ $or: [{ school: schoolId }, { userId: schoolId }] })
    .sort({ createdAt: -1 });
  const activeScheduleId = pontoConfig?.activeTimetableId || (all[0] as any)?.scheduleId;
  if (!activeScheduleId) return all;
  const filtered = all.filter((t: any) => String(t.scheduleId) === String(activeScheduleId));
  return filtered.length > 0 ? filtered : all;
}

// GET /api/teacher-frequency-report/workload/:teacherId
// Calcular carga horária prevista de um professor baseado no calendário letivo
router.get('/workload/:teacherId', auth, async (req: AuthRequest, res) => {
  try {
    const { teacherId } = req.params;
    const { month, year } = req.query;
    const schoolId = req.user?.schoolId || req.user?.id;

    if (!schoolId) {
      return res.status(400).json({ message: 'School ID não encontrado' });
    }

    // Buscar professor (apenas da escola logada)
    const teacher = await Teacher.findOne({ _id: teacherId, schoolId });
    if (!teacher) {
      return res.status(404).json({ message: 'Professor não encontrado' });
    }

    // Buscar disciplinas que o professor leciona (campos são String, não ObjectId refs)
    const teacherSubjects = await TeacherSubject.find({ teacherId, schoolId });

    // Buscar dias letivos do mês (regular + saturday) — usar Date objects para query correta
    const startOfMonth = new Date(Number(year), Number(month) - 1, 1);
    const endOfMonth = new Date(Number(year), Number(month), 0, 23, 59, 59, 999);

    const schoolDays = await SchoolDay.find({
      schoolId,
      date: { $gte: startOfMonth, $lte: endOfMonth },
      dayType: { $in: ['regular', 'saturday'] }
    });

    // Buscar apenas os horários do quadro vigente
    const timetables = await getActiveTimetables(schoolId);

    // Pré-carregar disciplinas e turmas (Subject tem schoolId, Class tem userId)
    const timetableClassIds = [...new Set(timetables.map((t: any) => t.classId?.toString()).filter(Boolean))];
    const timetableSubjectIds = [...new Set(
      timetables.flatMap((t: any) => t.slots?.map((s: any) => s.subjectId?.toString()).filter(Boolean) || [])
    )];
    const allSubjects = await Subject.find(timetableSubjectIds.length > 0 ? { _id: { $in: timetableSubjectIds } } : { schoolId });
    const allClasses = await Class.find(timetableClassIds.length > 0 ? { _id: { $in: timetableClassIds } } : { userId: schoolId });
    const subjectMap = new Map(allSubjects.map((s: any) => [s._id.toString(), s]));
    const classMap = new Map(allClasses.map((c: any) => [c._id.toString(), c]));

    // Calcular aulas por disciplina/turma
    const workloadBySubjectClass: any[] = [];

    for (const ts of teacherSubjects) {
      const subjectId = ts.subjectId?.toString();
      const classId = ts.classId?.toString();
      const subject = subjectId ? subjectMap.get(subjectId) : null;
      const classObj = classId ? classMap.get(classId) : null;

      if (!subject || !classObj) continue;

      // Contar quantas aulas por semana esse professor tem nessa disciplina/turma
      let weeklyClasses = ts.weeklyHours || 0;

      // Se não tem weeklyHours definido, calcular pelo horário gerado
      if (!weeklyClasses) {
        const timetable = timetables.find((t: any) => 
          t.slots?.some((s: any) => 
            s.teacherId === teacherId && 
            s.subjectId === subjectId && 
            s.classId === classId
          )
        );

        if (timetable) {
          weeklyClasses = timetable.slots.filter((s: any) => 
            s.teacherId === teacherId && 
            s.subjectId === subjectId && 
            s.classId === classId
          ).length;
        }
      }

      // Calcular quantas semanas letivas tem no mês
      const totalWeeks = Math.floor(schoolDays.length / 5); // Estimativa: 5 dias letivos = 1 semana
      const predictedClasses = weeklyClasses * totalWeeks;

      workloadBySubjectClass.push({
        subjectId: subject._id,
        subjectName: (subject as any).name,
        classId: classObj._id,
        className: (classObj as any).name,
        weeklyClasses,
        totalSchoolDays: schoolDays.length,
        predictedClasses,
        givenClasses: 0, // Será preenchido com dados reais
        deficit: 0,
        surplus: 0
      });
    }

    res.json({
      teacherId: teacher._id,
      teacherName: (teacher as any).name,
      weeklyWorkload: (teacher as any).weeklyWorkload || 0,
      month,
      year,
      totalSchoolDays: schoolDays.length,
      workloadBySubjectClass
    });

  } catch (error: any) {
    console.error('Erro ao calcular carga horária:', error);
    res.status(500).json({ message: 'Erro ao calcular carga horária', error: error.message });
  }
});

// GET /api/teacher-frequency-report/deficit-surplus
// Relatório de déficits e saldos de todos os professores
router.get('/deficit-surplus', auth, async (req: AuthRequest, res) => {
  try {
    const { month, year, startDate: startDateParam, endDate: endDateParam } = req.query;
    const schoolId = req.user?.schoolId || req.user?.id;

    if (!schoolId) {
      return res.status(400).json({ message: 'School ID não encontrado' });
    }

    // Aceitar período customizado (startDate/endDate) OU mês/ano
    let startOfMonth: Date;
    let endOfMonth: Date;
    let startDateStr: string;
    let endDateStr: string;
    let reportMonth: number;
    let reportYear: number;

    if (startDateParam && endDateParam) {
      // Período customizado
      startOfMonth = new Date(String(startDateParam) + 'T00:00:00');
      endOfMonth = new Date(String(endDateParam) + 'T23:59:59.999');
      startDateStr = String(startDateParam);
      endDateStr = String(endDateParam);
      reportMonth = startOfMonth.getMonth() + 1;
      reportYear = startOfMonth.getFullYear();
    } else {
      if (!month || !year) {
        return res.status(400).json({ message: 'Mês e ano são obrigatórios (ou use startDate/endDate)' });
      }
      startOfMonth = new Date(Number(year), Number(month) - 1, 1);
      endOfMonth = new Date(Number(year), Number(month), 0, 23, 59, 59, 999);
      startDateStr = `${year}-${String(month).padStart(2, '0')}-01`;
      const lastDay = new Date(Number(year), Number(month), 0).getDate();
      endDateStr = `${year}-${String(month).padStart(2, '0')}-${lastDay}`;
      reportMonth = Number(month);
      reportYear = Number(year);
    }

    // Buscar todos os professores ativos
    const teachers = await Teacher.find({ schoolId, isActive: true });

    const reports = [];

    const schoolDays = await SchoolDay.find({
      schoolId,
      date: { $gte: startOfMonth, $lte: endOfMonth },
      dayType: { $in: ['regular', 'saturday'] }
    });

    // Buscar apenas os horários do quadro VIGENTE (mesma regra do ponto eletrônico)
    const timetables = await getActiveTimetables(schoolId);

    // Pré-carregar todas as disciplinas e turmas para evitar N+1 queries
    // Subject tem schoolId, Class tem userId - usar IDs dos horários para carregar
    const allClassIds = [...new Set(timetables.map((t: any) => t.classId?.toString()).filter(Boolean))];
    const allSubjectIds = [...new Set(
      timetables.flatMap((t: any) => t.slots?.map((s: any) => s.subjectId?.toString()).filter(Boolean) || [])
    )];
    const allSubjects = await Subject.find(allSubjectIds.length > 0 ? { _id: { $in: allSubjectIds } } : { schoolId });
    const allClasses = await Class.find(allClassIds.length > 0 ? { _id: { $in: allClassIds } } : { userId: schoolId });
    const subjectMap = new Map(allSubjects.map((s: any) => [s._id.toString(), s]));
    const classMap = new Map(allClasses.map((c: any) => [c._id.toString(), c]));

    // Mapear dias da semana para comparação com slots do horário
    const getDayName = (schoolDay: any): string => {
      // Se tiver followWeekday definido (qualquer tipo de dia), usar o dia que ele segue
      if (schoolDay.followWeekday) {
        const weekdayMap: { [key: string]: string } = {
          'monday': 'Segunda',
          'tuesday': 'Terça',
          'wednesday': 'Quarta',
          'thursday': 'Quinta',
          'friday': 'Sexta'
        };
        return weekdayMap[schoolDay.followWeekday] || '';
      }
      // Dia normal - schoolDay.date é um Date object do MongoDB
      const dateObj = new Date(schoolDay.date);
      const dayMap: { [key: number]: string } = {
        0: 'Domingo',
        1: 'Segunda',
        2: 'Terça',
        3: 'Quarta',
        4: 'Quinta',
        5: 'Sexta',
        6: 'Sábado'
      };
      return dayMap[dateObj.getUTCDay()] || '';
    };

    // Pré-carregar todos os pagamentos do período antes do loop de professores
    const allPaymentsPre = await ClassPayment.find({
      schoolId,
      date: { $gte: startDateStr, $lte: endDateStr },
    }).sort({ date: 1, period: 1 });

    // Janela de permanência do ponto de professores (para Horário Pedagógico)
    const permCfg = await TeacherPontoLink.findOne({ schoolId, isActive: true })
      .select('schoolDayStart schoolDayEnd').lean() as any;
    const permWindowStart = permCfg?.schoolDayStart || '07:00';
    const permWindowEndCfg = permCfg?.schoolDayEnd || '';
    const toMinP = (time: string) => { const [h, m] = String(time || '').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
    const todayBrt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

    for (const teacher of teachers) {
      // Buscar disciplinas e turmas do professor (TeacherSubject tem String IDs, não refs)
      const teacherSubjects = await TeacherSubject.find({ 
        teacherId: teacher._id, 
        schoolId,
        ...(reportYear ? { schoolYear: reportYear } : {}),
      });

      // Buscar registros de frequência do mês (TeacherAttendance.date é String)
      const attendanceRecords = await TeacherAttendance.find({
        schoolId,
        teacherId: teacher._id,
        date: { $gte: startDateStr, $lte: endDateStr }
      });

      const subjectClassDetails = [];
      let totalPredicted = 0;
      let totalGiven = 0;
      let totalFuturePredicted = 0; // aulas de dias futuros — excluídas do déficit real
      let totalPaidAbsences = 0; // ausências abatidas por pagamento/reposição
      let totalJustified = 0; // aulas abonadas (atestado) — não contam como déficit

      // Rastrear pares subjectId+classId já processados via TeacherSubject
      const processedPairs = new Set<string>();

      // Indexar registros de frequência por data para lookup rápido
      const attendanceByDate = new Map<string, any>();
      for (const record of attendanceRecords) {
        attendanceByDate.set(record.date, record);
      }

      // Data de hoje para saber quais dias já passaram
      const today = new Date();
      today.setHours(23, 59, 59, 999);

      for (const ts of teacherSubjects) {
        // subjectId e classId são String simples (sem ref), NÃO usar .populate()
        const subjectId = ts.subjectId?.toString();
        const classId = ts.classId?.toString();

        if (!subjectId || !classId) continue;

        // Buscar documentos reais de Subject e Class pelo mapa pré-carregado
        const subject = subjectMap.get(subjectId);
        const classObj = classMap.get(classId);

        if (!subject || !classObj) continue;

        const pairKey = `${subjectId}_${classId}`;
        processedPairs.add(pairKey);

        // CONTAR AULAS PREVISTAS e DADAS por disciplina/turma dia a dia
        let predicted = 0;
        let given = 0;
        let justified = 0; // aulas abonadas por atestado
        let paidAbsencesCount = 0; // contador de ausências abatidas por pagamento
        const absenceDates: any[] = [];
        const absenceDateSet = new Set<string>();
        const futureDates: any[] = [];
        
        for (const schoolDay of schoolDays) {
          const targetDay = getDayName(schoolDay);
          if (!targetDay) continue;
          
          // Contar aulas do professor nesta disciplina/turma neste dia no horário
          let scheduledInDay = 0;
          for (const timetable of timetables) {
            if (timetable.slots && timetable.classId?.toString() === classId) {
              scheduledInDay += timetable.slots.filter((slot: any) => 
                slot.day === targetDay &&
                slot.teacherId === teacher._id.toString() &&
                slot.subjectId === subjectId
              ).length;
            }
          }
          
          predicted += scheduledInDay;

          const schoolDayDate = new Date(schoolDay.date);
          const dayStr = schoolDayDate.toISOString().split('T')[0];

          if (schoolDayDate <= today && scheduledInDay > 0) {
            const record = attendanceByDate.get(dayStr);

            if (record && record.classes && Array.isArray(record.classes)) {
              const classesPresent = record.classes.filter((cls: any) => 
                cls.status === 'present' &&
                cls.subjectId === subjectId &&
                cls.classId === classId
              ).length;
              given += classesPresent;
              const classesJustified = record.classes.filter((cls: any) =>
                cls.status === 'justified' &&
                cls.subjectId === subjectId &&
                cls.classId === classId
              ).length;
              justified += classesJustified;

              if (classesPresent + classesJustified < scheduledInDay) {
                const absentEntries = (record.classes as any[]).filter((c: any) =>
                  c.status === 'absent' && c.subjectId === subjectId && c.classId === classId
                );
                const toProcess = absentEntries.length > 0 ? absentEntries : [{ period: null }];
                for (const entry of toProcess) {
                  const key = `${dayStr}_${entry.period ?? ''}`;
                  if (absenceDateSet.has(key)) continue;
                  absenceDateSet.add(key);
                  // Buscar pagamento para esta ausência (por período se disponível)
                  const payment = allPaymentsPre.find(p =>
                    p.absentTeacherId === teacher._id.toString() &&
                    p.date === dayStr &&
                    p.classId === classId &&
                    p.subjectId === subjectId &&
                    (entry.period == null || p.period === entry.period)
                  ) || allPaymentsPre.find(p =>
                    p.absentTeacherId === teacher._id.toString() &&
                    p.date === dayStr &&
                    p.classId === classId
                  );
                  // Ausência paga/preenchida conta como aula dada (abate o déficit)
                  if (payment && (payment.status === 'paid' || payment.status === 'filled')) {
                    given += 1;
                    paidAbsencesCount++;
                  }
                  const isSelfRepaid = payment?.substituteTeacherId === teacher._id.toString() ||
                    payment?.substituteTeacherId === String(teacher._id);
                  // Para auto-reposição de sábado, extrair data real do campo notes
                  // (compatibilidade retroativa: registros antigos têm filledAt=data de cadastro)
                  let paymentDateVal: Date | null = payment ? (payment.filledAt || (payment as any).updatedAt || null) : null;
                  if (payment && isSelfRepaid && (payment as any).notes) {
                    const mSat = String((payment as any).notes).match(/sábado de reposição (\d{4}-\d{2}-\d{2})/);
                    if (mSat) paymentDateVal = new Date(mSat[1] + 'T12:00:00');
                  }
                  absenceDates.push({
                    date: dayStr,
                    period: entry.period ?? null,
                    paymentStatus: payment ? payment.status : null,
                    paymentDate: paymentDateVal,
                    substituteTeacherName: payment
                      ? (isSelfRepaid ? `Prof. próprio — ${payment.substituteTeacherName || 'Reposição'}` : payment.substituteTeacherName)
                      : null,
                  });
                }
              }
            } else {
              // SEM registro de frequência para este dia passado: assumir presente
              given += scheduledInDay;
            }
          } else if (schoolDayDate > today && scheduledInDay > 0) {
            // Dia futuro com aulas agendadas — contribui para o déficit por não terem sido ministradas ainda
            futureDates.push({ date: dayStr, periodsCount: scheduledInDay });
          }
        }

        absenceDates.sort((a, b) => a.date.localeCompare(b.date));
        futureDates.sort((a: any, b: any) => a.date.localeCompare(b.date));
        // Déficit real = apenas dias passados (dias futuros ainda não ocorreram)
        const futurePred = futureDates.reduce((sum: number, fd: any) => sum + fd.periodsCount, 0);
        // Aulas justificadas (atestado) são abonadas: saem da base de cálculo
        const pastPredicted = predicted - futurePred - justified;
        const deficit = pastPredicted > given ? pastPredicted - given : 0;
        const surplus = given > pastPredicted ? given - pastPredicted : 0;

        totalPredicted += predicted;
        totalGiven += given;
        totalJustified += justified;
        totalFuturePredicted += futurePred;
        totalPaidAbsences += paidAbsencesCount;

        subjectClassDetails.push({
          subjectId: subject._id,
          subjectName: (subject as any).name,
          classId: classObj._id,
          className: (classObj as any).name,
          predictedClasses: predicted,
          givenClasses: given,
          justifiedClasses: justified,
          paidAbsencesCount,
          deficit,
          surplus,
          absenceDates,
          futureDates,
        });
      }

      // FALLBACK: Incluir pares de disciplina/turma dos registros de frequência
      // que NÃO estão em TeacherSubject (ex: aulas do horário sem lotação cadastrada)
      for (const record of attendanceRecords) {
        if (!record.classes || !Array.isArray(record.classes)) continue;
        
        for (const cls of record.classes as any[]) {
          const pairKey = `${cls.subjectId}_${cls.classId}`;
          if (processedPairs.has(pairKey)) continue;
          processedPairs.add(pairKey);

          // Contar aulas dadas/previstas dia a dia (mesma lógica)
          let given = 0;
          let predicted = 0;
          let justifiedFb = 0;
          let paidAbsencesCountFb = 0;
          const absenceDatesFallback: any[] = [];
          const absenceDateSetFb = new Set<string>();
          const futureDatesFallback: any[] = [];

          for (const schoolDay of schoolDays) {
            const targetDay = getDayName(schoolDay);
            if (!targetDay) continue;

            let scheduledInDay = 0;
            for (const timetable of timetables) {
              if (timetable.slots && timetable.classId?.toString() === cls.classId) {
                scheduledInDay += timetable.slots.filter((slot: any) =>
                  slot.day === targetDay &&
                  slot.teacherId === teacher._id.toString() &&
                  slot.subjectId === cls.subjectId
                ).length;
              }
            }

            predicted += scheduledInDay;

            const schoolDayDate = new Date(schoolDay.date);
            const dayStr = schoolDayDate.toISOString().split('T')[0];

            if (schoolDayDate <= today && scheduledInDay > 0) {
              const dayRecord = attendanceByDate.get(dayStr);

              if (dayRecord && dayRecord.classes && Array.isArray(dayRecord.classes)) {
                const presentCount = dayRecord.classes.filter((c: any) =>
                  c.status === 'present' &&
                  c.subjectId === cls.subjectId &&
                  c.classId === cls.classId
                ).length;
                given += presentCount;
                const justifiedCount = dayRecord.classes.filter((c: any) =>
                  c.status === 'justified' &&
                  c.subjectId === cls.subjectId &&
                  c.classId === cls.classId
                ).length;
                justifiedFb += justifiedCount;

                if (presentCount + justifiedCount < scheduledInDay) {
                  const absentEntries = (dayRecord.classes as any[]).filter((c: any) =>
                    c.status === 'absent' && c.subjectId === cls.subjectId && c.classId === cls.classId
                  );
                  const toProcess = absentEntries.length > 0 ? absentEntries : [{ period: null }];
                  for (const entry of toProcess) {
                    const key = `${dayStr}_${entry.period ?? ''}`;
                    if (absenceDateSetFb.has(key)) continue;
                    absenceDateSetFb.add(key);
                    const payment = allPaymentsPre.find(p =>
                      p.absentTeacherId === teacher._id.toString() &&
                      p.date === dayStr &&
                      p.classId === cls.classId &&
                      p.subjectId === cls.subjectId &&
                      (entry.period == null || p.period === entry.period)
                    ) || allPaymentsPre.find(p =>
                      p.absentTeacherId === teacher._id.toString() &&
                      p.date === dayStr &&
                      p.classId === cls.classId
                    );
                    // Ausência paga/preenchida conta como aula dada (abate o déficit)
                    if (payment && (payment.status === 'paid' || payment.status === 'filled')) {
                      given += 1;
                      paidAbsencesCountFb++;
                    }
                    const isSelfRepaid = payment?.substituteTeacherId === teacher._id.toString() ||
                      payment?.substituteTeacherId === String(teacher._id);
                    // Para auto-reposição de sábado, extrair data real do campo notes
                    // (compatibilidade retroativa: registros antigos têm filledAt=data de cadastro)
                    let paymentDateFb: Date | null = payment ? (payment.filledAt || (payment as any).updatedAt || null) : null;
                    if (payment && isSelfRepaid && (payment as any).notes) {
                      const mSat = String((payment as any).notes).match(/sábado de reposição (\d{4}-\d{2}-\d{2})/);
                      if (mSat) paymentDateFb = new Date(mSat[1] + 'T12:00:00');
                    }
                    absenceDatesFallback.push({
                      date: dayStr,
                      period: entry.period ?? null,
                      paymentStatus: payment ? payment.status : null,
                      paymentDate: paymentDateFb,
                      substituteTeacherName: payment
                        ? (isSelfRepaid ? `Prof. próprio — ${payment.substituteTeacherName || 'Reposição'}` : payment.substituteTeacherName)
                        : null,
                    });
                  }
                }
              } else {
                given += scheduledInDay;
              }
            } else if (schoolDayDate > today && scheduledInDay > 0) {
              futureDatesFallback.push({ date: dayStr, periodsCount: scheduledInDay });
            }
          }

          absenceDatesFallback.sort((a, b) => a.date.localeCompare(b.date));
          futureDatesFallback.sort((a: any, b: any) => a.date.localeCompare(b.date));
          const futurePredFb = futureDatesFallback.reduce((sum: number, fd: any) => sum + fd.periodsCount, 0);
          // Aulas justificadas (atestado) são abonadas: saem da base de cálculo
          const pastPredictedFb = predicted - futurePredFb - justifiedFb;
          const deficit = pastPredictedFb > given ? pastPredictedFb - given : 0;
          const surplus = given > pastPredictedFb ? given - pastPredictedFb : 0;
          totalPredicted += predicted;
          totalGiven += given;
          totalJustified += justifiedFb;
          totalFuturePredicted += futurePredFb;
          totalPaidAbsences += paidAbsencesCountFb;

          subjectClassDetails.push({
            subjectId: cls.subjectId,
            subjectName: cls.subjectName || (subjectMap.get(cls.subjectId) as any)?.name || 'Disciplina',
            classId: cls.classId,
            className: cls.className || (classMap.get(cls.classId) as any)?.name || 'Turma',
            predictedClasses: predicted,
            givenClasses: given,
            justifiedClasses: justifiedFb,
            paidAbsencesCount: paidAbsencesCountFb,
            deficit,
            surplus,
            absenceDates: absenceDatesFallback,
            futureDates: futureDatesFallback,
          });
        }
      }

      const totalPastPredicted = totalPredicted - totalFuturePredicted - totalJustified;
      const totalDeficit = totalPastPredicted > totalGiven ? totalPastPredicted - totalGiven : 0;
      const totalSurplus = totalGiven > totalPastPredicted ? totalGiven - totalPastPredicted : 0;
      const electronicClassRecords = attendanceRecords.flatMap((record: any) =>
        (record.classes || [])
          .filter((cls: any) => cls.status === 'present' && (cls.markedByElectronicPoint || cls.entryTime))
          .map((cls: any) => ({
            date: record.date,
            period: cls.period,
            subjectName: cls.subjectName,
            className: cls.className,
            entryTime: cls.entryTime,
            punctualityStatus: cls.punctualityStatus || 'on_time',
            lateMinutes: cls.lateMinutes || 0,
            requiresReview: Boolean(cls.requiresReview),
            exceptionReason: cls.exceptionReason || '',
            justification: cls.justification || '',
          }))
      );
      const exceptionRecords = electronicClassRecords.filter(record => record.requiresReview);
      const schoolPresenceDays = attendanceRecords.filter((record: any) => record.schoolPresenceComplete).length;
      const schoolEntryOnlyDays = attendanceRecords.filter((record: any) =>
        record.schoolEntryTime && !record.schoolPresenceComplete
      ).length;
      const schoolLateArrivalDays = attendanceRecords.filter((record: any) =>
        (record.schoolArrivalDelayMinutes || 0) > 0
      ).length;

      // ── Permanência: Horário Pedagógico × tempo fora da escola ──────────────
      // Na escola e fora de sala = Horário Pedagógico; sem registro de entrada
      // em dia já encerrado = fora da escola/fora do serviço (salvo dia abonado)
      let permPresenceMinutes = 0;
      let permClassMinutes = 0;
      let permPedagogicalMinutes = 0;
      let permOutMinutes = 0;
      const permNoRegisterDates: string[] = [];
      const permEntryOnlyDates: string[] = [];
      for (const rec of attendanceRecords as any[]) {
        const dayClasses = rec.classes || [];
        if (dayClasses.length > 0 && dayClasses.every((c: any) => c.status === 'justified')) continue; // abonado
        const lastEnd = dayClasses.map((c: any) => c.endTime).filter(Boolean)
          .sort((a: string, b: string) => toMinP(b) - toMinP(a))[0] || '';
        const dayEnd = permWindowEndCfg && (!lastEnd || toMinP(permWindowEndCfg) >= toMinP(lastEnd))
          ? permWindowEndCfg : lastEnd;
        const expectedMin = dayEnd ? Math.max(0, toMinP(dayEnd) - toMinP(permWindowStart)) : 0;
        const inClassMin = dayClasses
          .filter((c: any) => c.status === 'present' && !c.isPedagogical && c.startTime && c.endTime)
          .reduce((sum: number, c: any) => sum + Math.max(0, toMinP(c.endTime) - toMinP(c.startTime)), 0);
        permClassMinutes += inClassMin;
        if (rec.schoolEntryTime && rec.schoolExitTime) {
          const stayed = Math.max(0, toMinP(rec.schoolExitTime) - toMinP(rec.schoolEntryTime));
          permPresenceMinutes += stayed;
          permPedagogicalMinutes += Math.max(0, stayed - inClassMin);
          permOutMinutes += Math.max(0, expectedMin - stayed);
        } else if (rec.date < todayBrt) {
          if (rec.schoolEntryTime) {
            permEntryOnlyDates.push(rec.date);
          } else {
            permNoRegisterDates.push(rec.date);
            permOutMinutes += expectedMin;
          }
        }
      }

      // Incluir professor no relatório se tiver dados (TeacherSubject OU frequência)
      if (subjectClassDetails.length > 0 || attendanceRecords.length > 0) {
        reports.push({
          teacherId: teacher._id,
          teacherName: teacher.name,
          weeklyWorkload: (teacher as any).weeklyWorkload || 0,
          totalPredictedClasses: totalPredicted,
          totalGivenClasses: totalGiven,
          totalJustifiedClasses: totalJustified,
          totalDeficit,
          totalSurplus,
          totalPaidAbsences,
          electronicPointSummary: {
            confirmedClasses: electronicClassRecords.length,
            punctualClasses: electronicClassRecords.filter(record => record.punctualityStatus === 'on_time').length,
            lateClasses: electronicClassRecords.filter(record => record.punctualityStatus === 'late').length,
            exceptionClasses: exceptionRecords.length,
            schoolPresenceDays,
            schoolEntryOnlyDays,
            schoolLateArrivalDays,
            exceptionRecords,
          },
          permanence: {
            windowStart: permWindowStart,
            windowEnd: permWindowEndCfg,
            presenceMinutes: permPresenceMinutes,
            classMinutes: permClassMinutes,
            pedagogicalMinutes: permPedagogicalMinutes,
            outOfSchoolMinutes: permOutMinutes,
            noRegisterDates: permNoRegisterDates,
            entryOnlyDates: permEntryOnlyDates,
          },
          subjectClassDetails
        });
      }
    }

    // Ordenar relatórios alfabeticamente por nome do professor
    reports.sort((a, b) => a.teacherName.localeCompare(b.teacherName, 'pt-BR'));

    // ──────────────────────────────────────────────────────
    // Enriquecer relatório com dados de Pagamento de Aulas
    // ──────────────────────────────────────────────────────
    const allPayments = allPaymentsPre;

    for (const report of reports) {
      const tid = report.teacherId.toString();

      // Aulas cobertas por substituto (professor estava ausente, OUTRO professor cobriu)
      // Excluir auto-reposição (próprio professor repôs suas próprias aulas no sábado)
      const coveredBySubstitute = allPayments
        .filter(p => p.absentTeacherId === tid && p.substituteTeacherName && String(p.substituteTeacherId) !== tid)
        .map(p => ({
          date: p.date,
          period: p.period,
          startTime: p.startTime,
          endTime: p.endTime,
          className: p.className,
          subjectName: p.subjectName,
          substituteTeacherName: p.substituteTeacherName,
          status: p.status,
          filledViaLink: p.filledViaLink,
          paymentId: p._id,
        }));

      // Aulas dadas como substituto (esse professor cobriu ausência de OUTRO professor)
      // Excluir auto-reposição (próprio professor repôs suas próprias aulas no sábado)
      const givenAsSubstitute = allPayments
        .filter(p => (p.substituteTeacherName === report.teacherName ||
                     (p.substituteTeacherId && p.substituteTeacherId === tid))
                     && p.absentTeacherId !== tid) // excluir auto-reposição
        .map(p => ({
          date: p.date,
          period: p.period,
          startTime: p.startTime,
          endTime: p.endTime,
          className: p.className,
          subjectName: p.subjectName,
          absentTeacherName: p.absentTeacherName,
          status: p.status,
          filledViaLink: p.filledViaLink,
          paymentId: p._id,
        }));

      (report as any).coveredBySubstitute = coveredBySubstitute;
      (report as any).givenAsSubstitute = givenAsSubstitute;
      (report as any).totalCoveredClasses = coveredBySubstitute.length;
      (report as any).totalSubstituteClasses = givenAsSubstitute.length;
    }

    // ── Déficit de slots sem professor (teacherId = '') ─────────────────────
    // Slots no horário sem professor lotado = aula sempre ausente até ser lotada
    const unassignedMap = new Map<string, {
      subjectId: string; subjectName: string; classId: string; className: string;
      predictedClasses: number; deficit: number;
    }>();
    const todayUA = new Date();
    todayUA.setHours(23, 59, 59, 999);

    for (const timetable of timetables) {
      const timetableClassId = timetable.classId?.toString();
      if (!timetable.slots) continue;
      for (const slot of timetable.slots as any[]) {
        // Só processa slots SEM professor atribuído
        if (slot.teacherId && slot.teacherId !== '') continue;
        const subjectId = slot.subjectId?.toString();
        if (!subjectId) continue;
        const key = `${subjectId}_${timetableClassId}`;
        if (!unassignedMap.has(key)) {
          const subject = subjectMap.get(subjectId);
          const classObj = timetableClassId ? classMap.get(timetableClassId) : null;
          unassignedMap.set(key, {
            subjectId,
            subjectName: (subject as any)?.name || 'Disciplina',
            classId: timetableClassId || '',
            className: (classObj as any)?.name || 'Turma',
            predictedClasses: 0,
            deficit: 0,
          });
        }
        const entry = unassignedMap.get(key)!;
        for (const schoolDay of schoolDays) {
          const targetDay = getDayName(schoolDay);
          if (targetDay !== slot.day) continue;
          const schoolDayDate = new Date(schoolDay.date);
          if (schoolDayDate <= todayUA) {
            entry.predictedClasses += 1;
            entry.deficit += 1; // sem professor = sempre ausente
          }
        }
      }
    }

    const unassignedDeficits = Array.from(unassignedMap.values())
      .filter(u => u.deficit > 0)
      .sort((a, b) => a.subjectName.localeCompare(b.subjectName, 'pt-BR'));
    const totalUnassignedDeficit = unassignedDeficits.reduce((sum, u) => sum + u.deficit, 0);

    res.json({
      month: reportMonth,
      year: reportYear,
      startDate: startDateStr,
      endDate: endDateStr,
      totalTeachers: teachers.length,
      reports,
      unassignedDeficits,
      totalUnassignedDeficit,
    });

  } catch (error: any) {
    console.error('Erro ao gerar relatório:', error);
    res.status(500).json({ message: 'Erro ao gerar relatório', error: error.message });
  }
});

export default router;
