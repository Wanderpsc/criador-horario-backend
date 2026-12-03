/**
 * Sistema Criador de Horário de Aula Escolar
 * © 2025 Wander Pires Silva Coelho
 * Serviço: Afastamentos (atestados e férias) integrados ao ponto eletrônico
 *
 * Regras (CLT / Lei 605/49):
 * - Atestado médico abona a falta (art. 6º, §1º, "f" da Lei 605/49): o dia é
 *   justificado no ponto e não gera desconto, salvo quando a escola registrar
 *   dias de reposição (makeupDays) — nesse caso é gerado alerta de dívida.
 * - Férias (CLT arts. 129-130): os dias de gozo são registrados como "Férias"
 *   no ponto, sem prejuízo na contagem de dias trabalhados.
 */
import MedicalCertificate from '../models/MedicalCertificate';
import Ferias from '../models/Ferias';
import EmployeeAttendance from '../models/EmployeeAttendance';
import TeacherAttendance from '../models/TeacherAttendance';
import Notification from '../models/Notification';

export interface LeaveInfo {
  type: 'medical' | 'vacation';
  label: string;        // Texto para justification/observations
  startDate: string;    // YYYY-MM-DD
  endDate: string;      // YYYY-MM-DD
  sourceId: string;
}

// ─── Consulta de afastamento para uma pessoa/data ────────────────────────────

export async function getLeaveForDate(
  schoolId: string,
  personType: 'employee' | 'teacher',
  personId: string,
  date: string
): Promise<LeaveInfo | null> {
  const cert = await MedicalCertificate.findOne({
    schoolId,
    personType,
    personId: String(personId),
    startDate: { $lte: date },
    endDate: { $gte: date },
  }).lean() as any;
  if (cert) {
    return {
      type: 'medical',
      label: buildMedicalLabel(cert),
      startDate: cert.startDate,
      endDate: cert.endDate,
      sourceId: String(cert._id),
    };
  }
  if (personType === 'employee') {
    const ferias = await Ferias.findOne({
      schoolId,
      employeeId: String(personId),
      status: { $ne: 'cancelado' },
      dataInicio: { $lte: date },
      dataFim: { $gte: date },
    }).lean() as any;
    if (ferias) {
      return {
        type: 'vacation',
        label: `Férias — gozo de ${ferias.dataInicio} a ${ferias.dataFim} (CLT arts. 129-130)`,
        startDate: ferias.dataInicio,
        endDate: ferias.dataFim,
        sourceId: String(ferias._id),
      };
    }
  }
  return null;
}

// Carrega todos os afastamentos vigentes numa janela de datas, para o job de
// faltas automáticas (evita 1 consulta por funcionário/dia).
export async function loadLeavesForWindow(oldestDate: string, newestDate: string) {
  const [certs, feriasList] = await Promise.all([
    MedicalCertificate.find({
      startDate: { $lte: newestDate },
      endDate: { $gte: oldestDate },
      personType: { $in: ['employee', 'teacher'] },
    }).lean() as any,
    Ferias.find({
      status: { $ne: 'cancelado' },
      dataInicio: { $lte: newestDate },
      dataFim: { $gte: oldestDate },
    }).lean() as any,
  ]);

  // chave: `${schoolId}|${personType}|${personId}`
  const map = new Map<string, LeaveInfo[]>();
  const push = (key: string, info: LeaveInfo) => {
    map.set(key, [...(map.get(key) || []), info]);
  };
  for (const cert of certs as any[]) {
    if (!cert.personId) continue;
    push(`${cert.schoolId}|${cert.personType}|${cert.personId}`, {
      type: 'medical',
      label: buildMedicalLabel(cert),
      startDate: cert.startDate,
      endDate: cert.endDate,
      sourceId: String(cert._id),
    });
  }
  for (const ferias of feriasList as any[]) {
    push(`${ferias.schoolId}|employee|${ferias.employeeId}`, {
      type: 'vacation',
      label: `Férias — gozo de ${ferias.dataInicio} a ${ferias.dataFim} (CLT arts. 129-130)`,
      startDate: ferias.dataInicio,
      endDate: ferias.dataFim,
      sourceId: String(ferias._id),
    });
  }
  return map;
}

export function leaveOnDate(leaves: LeaveInfo[] | undefined, date: string): LeaveInfo | null {
  if (!leaves) return null;
  return leaves.find(l => l.startDate <= date && l.endDate >= date) || null;
}

function buildMedicalLabel(cert: any): string {
  const cids = (cert.cids || []).join(', ');
  return `Atestado médico de ${cert.days} dia(s) — ${cert.startDate} a ${cert.endDate}`
    + (cids ? ` (CID: ${cids})` : '')
    + '. Falta abonada (Lei 605/49, art. 6º, §1º, f).';
}

function listDates(startDate: string, endDate: string, maxDate: string): string[] {
  const dates: string[] = [];
  const end = endDate < maxDate ? endDate : maxDate;
  let cursor = new Date(`${startDate}T00:00:00.000Z`);
  const limit = new Date(`${end}T00:00:00.000Z`);
  let guard = 0;
  while (cursor <= limit && guard < 3700) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
    guard++;
  }
  return dates;
}

function todayBRT(): string {
  return new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// ─── Sincronização: atestado → ponto ─────────────────────────────────────────
// Justifica os dias já ocorridos do período do atestado no ponto do
// funcionário ou professor (dias futuros são tratados pelo job de faltas).

export async function syncCertificateToAttendance(cert: any): Promise<{ updatedDays: number }> {
  if (!cert?.personId || !['employee', 'teacher'].includes(cert.personType)) {
    return { updatedDays: 0 };
  }
  const label = buildMedicalLabel(cert);
  const dates = listDates(cert.startDate, cert.endDate, todayBRT());
  let updatedDays = 0;

  if (cert.personType === 'employee') {
    for (const date of dates) {
      const existing = await EmployeeAttendance.findOne({
        schoolId: cert.schoolId,
        employeeId: String(cert.personId),
        date,
      });
      if (existing) {
        // Não sobrescrever dias em que houve trabalho registrado
        if (['present', 'partial', 'overtime_only'].includes(existing.status)) continue;
        if (existing.status === 'medical_leave' && existing.justification === label) continue;
        existing.status = 'medical_leave';
        existing.justification = label;
        existing.deficitMinutes = 0; // falta abonada não gera dívida de minutos
        await existing.save();
        updatedDays++;
      } else {
        await EmployeeAttendance.create({
          schoolId: cert.schoolId,
          employeeId: String(cert.personId),
          employeeName: cert.personName,
          date,
          dayOfWeek: dayKeyOf(date),
          shift: 'integral',
          status: 'medical_leave',
          justification: label,
          workedMinutes: 0,
          expectedMinutes: 0,
          deficitMinutes: 0,
          markedById: 'system',
          markedByName: 'Atestado médico',
          observations: label,
        });
        updatedDays++;
      }
    }
  } else {
    // Professor: justificar as aulas dos dias cobertos
    const records = await TeacherAttendance.find({
      schoolId: cert.schoolId,
      teacherId: String(cert.personId),
      date: { $in: dates },
    });
    for (const record of records) {
      let changed = false;
      for (const cls of (record as any).classes || []) {
        if (['pending', 'absent'].includes(cls.status)) {
          cls.status = 'justified';
          cls.justification = label;
          changed = true;
        }
      }
      if (changed) {
        await record.save();
        updatedDays++;
      }
    }
  }
  return { updatedDays };
}

// ─── Sincronização: férias → ponto ───────────────────────────────────────────

export async function syncFeriasToAttendance(ferias: any): Promise<{ updatedDays: number }> {
  if (!ferias?.employeeId || ferias.status === 'cancelado') return { updatedDays: 0 };
  const label = `Férias — gozo de ${ferias.dataInicio} a ${ferias.dataFim} (CLT arts. 129-130)`;
  const dates = listDates(ferias.dataInicio, ferias.dataFim, todayBRT());
  let updatedDays = 0;
  for (const date of dates) {
    const existing = await EmployeeAttendance.findOne({
      schoolId: ferias.schoolId,
      employeeId: String(ferias.employeeId),
      date,
    });
    if (existing) {
      if (['present', 'partial', 'overtime_only'].includes(existing.status)) continue;
      if (existing.status === 'vacation') continue;
      existing.status = 'vacation';
      existing.justification = label;
      existing.deficitMinutes = 0;
      await existing.save();
      updatedDays++;
    } else {
      await EmployeeAttendance.create({
        schoolId: ferias.schoolId,
        employeeId: String(ferias.employeeId),
        employeeName: ferias.nomeCompleto,
        date,
        dayOfWeek: dayKeyOf(date),
        shift: 'integral',
        status: 'vacation',
        justification: label,
        workedMinutes: 0,
        expectedMinutes: 0,
        deficitMinutes: 0,
        markedById: 'system',
        markedByName: 'Registro de férias',
        observations: label,
      });
      updatedDays++;
    }
  }
  return { updatedDays };
}

// ─── Alerta de dívida de reposição de atestado ──────────────────────────────
// Quando a escola registra dias de reposição no atestado (makeupDays), o
// sistema gera notificação de dívida de dias/horas a serem pagos.

export async function notifyCertificateDebt(cert: any): Promise<void> {
  const pendingDays = (cert.makeupDays || 0) - (cert.madeUpDays || 0);
  if (pendingDays <= 0) return;
  const title = `Dívida de reposição — ${cert.personName}`;
  // Evitar duplicar notificação não lida para o mesmo atestado
  const existing = await Notification.findOne({
    userId: cert.schoolId,
    'metadata.certificateId': String(cert._id),
    read: false,
  });
  const message =
    `${cert.personName} possui ${pendingDays} dia(s) de reposição pendente(s) ` +
    `referente(s) ao atestado de ${cert.startDate} a ${cert.endDate}. ` +
    `Motivo informado: ${cert.makeupReason || 'não informado'}. ` +
    `Acompanhe e registre os dias repostos na página de Atestados.`;
  if (existing) {
    existing.title = title;
    existing.message = message;
    await existing.save();
    return;
  }
  await Notification.create({
    type: 'system',
    title,
    message,
    priority: 'high',
    status: 'sent',
    read: false,
    actionUrl: '#/medical-certificates',
    schoolId: cert.schoolId,
    userId: cert.schoolId,
    metadata: { certificateId: String(cert._id), channel: 'internal' },
  });
}

function dayKeyOf(date: string): string {
  const DAYS_EN = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  return DAYS_EN[new Date(`${date}T12:00:00.000Z`).getUTCDay()];
}