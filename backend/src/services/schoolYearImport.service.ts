/**
 * Importação de dados entre anos letivos.
 * © 2025 Wander Pires Silva Coelho
 *
 * Copia os cadastros escolhidos do ano de origem (chave sourceKey) para o novo
 * ano (chave targetKey), gerando NOVOS _ids e remapeando todas as referências
 * entre coleções (teacherId, subjectId, classId, scheduleId etc.) por meio de
 * um mapa global id-antigo → id-novo. Registros de movimento (ponto,
 * frequência, calendário, pagamentos, atestados, férias) NUNCA são copiados —
 * cada ano começa com a história em branco.
 *
 * Links de ponto são MOVIDOS (não copiados) para preservar os tokens/QR codes
 * já instalados nos aparelhos.
 */
import mongoose from 'mongoose';
import Teacher from '../models/Teacher';
import Subject from '../models/Subject';
import Grade from '../models/Grade';
import Class from '../models/Class';
import Schedule from '../models/Schedule';
import Timetable from '../models/Timetable';
import GeneratedTimetable from '../models/GeneratedTimetable';
import TeacherSubject from '../models/TeacherSubject';
import Employee from '../models/Employee';
import AttendanceLink from '../models/AttendanceLink';
import TeacherPontoLink from '../models/TeacherPontoLink';
import SchoolPontoLink from '../models/SchoolPontoLink';

export interface ImportOptions {
  teachers?: boolean;
  subjects?: boolean;
  classes?: boolean;     // inclui séries (Grade)
  schedules?: boolean;   // grades de períodos/horários-base
  timetables?: boolean;  // horários montados (Timetable + GeneratedTimetable)
  workload?: boolean;    // lotação docente (TeacherSubject)
  employees?: boolean;
  pontoLinks?: boolean;  // mover links de ponto (QR codes continuam valendo)
}

export interface ImportResult {
  copied: Record<string, number>;
  movedLinks: number;
}

const TENANT_FIELDS = ['schoolId', 'userId', 'school'];

function isPlainObject(value: any): boolean {
  return value !== null && typeof value === 'object'
    && !(value instanceof mongoose.Types.ObjectId)
    && !(value instanceof Date)
    && !Buffer.isBuffer(value)
    && !Array.isArray(value);
}

/** Substitui, em profundidade, qualquer referência a um _id copiado. */
function deepRemap(value: any, idMap: Map<string, string>): any {
  if (value instanceof mongoose.Types.ObjectId) {
    const mapped = idMap.get(value.toString());
    return mapped ? new mongoose.Types.ObjectId(mapped) : value;
  }
  if (typeof value === 'string') {
    const mapped = idMap.get(value);
    return mapped ?? value;
  }
  if (Array.isArray(value)) return value.map(v => deepRemap(v, idMap));
  if (isPlainObject(value)) {
    const out: any = {};
    for (const [k, v] of Object.entries(value)) {
      // Chaves também podem ser ids (ex.: Class.subjectWeeklyHours é um Map keyed por subjectId)
      const mappedKey = idMap.get(k) ?? k;
      out[mappedKey] = deepRemap(v, idMap);
    }
    return out;
  }
  return value;
}

interface CopySpec {
  label: string;
  model: mongoose.Model<any>;
  filter: (sourceKey: string) => any;
  /** Ajustes finais no documento copiado (depois do remapeamento). */
  finalize?: (doc: any, targetKey: string, targetYear: number) => void;
  limit?: number;
  sort?: any;
}

function buildSpecs(options: ImportOptions, sourceYear: number): CopySpec[] {
  const tenantOr = (key: string) => ({ $or: [{ schoolId: key }, { userId: key }] });
  const specs: CopySpec[] = [];

  // Dependências: horários e lotação precisam dos cadastros-base
  const needTeachers = options.teachers || options.timetables || options.workload;
  const needSubjects = options.subjects || options.timetables || options.workload;
  const needClasses = options.classes || options.timetables || options.workload;
  const needSchedules = options.schedules || options.timetables;

  if (needSubjects) specs.push({ label: 'disciplinas', model: Subject, filter: tenantOr });
  if (needTeachers) specs.push({ label: 'professores', model: Teacher, filter: tenantOr });
  if (needClasses) {
    specs.push({ label: 'séries', model: Grade, filter: key => ({ userId: key }) });
    specs.push({ label: 'turmas', model: Class, filter: key => ({ userId: key }) });
  }
  if (needSchedules) specs.push({ label: 'horários-base', model: Schedule, filter: key => ({ userId: key }) });
  if (options.timetables) {
    specs.push({ label: 'grades fixas', model: Timetable, filter: key => ({ userId: key }) });
    specs.push({
      label: 'horários gerados',
      model: GeneratedTimetable,
      filter: key => ({ $or: [{ school: key }, { userId: key }] }),
      sort: { createdAt: -1 },
      limit: 20,
      finalize: (doc, _key, targetYear) => { if (doc.schoolYear) doc.schoolYear = targetYear; },
    });
  }
  if (options.workload) {
    specs.push({
      label: 'lotação docente',
      model: TeacherSubject,
      filter: key => ({
        ...tenantOr(key),
        $and: [{ $or: [{ schoolYear: sourceYear }, { schoolYear: { $exists: false } }, { schoolYear: null }] }],
      }),
      finalize: (doc, _key, targetYear) => { doc.schoolYear = targetYear; },
    });
  }
  if (options.employees) specs.push({ label: 'funcionários', model: Employee, filter: key => ({ schoolId: key }) });
  return specs;
}

export async function importYearData(
  sourceKey: string,
  targetKey: string,
  sourceYear: number,
  targetYear: number,
  options: ImportOptions
): Promise<ImportResult> {
  const specs = buildSpecs(options, sourceYear);
  const idMap = new Map<string, string>();
  const perSpecDocs: Array<{ spec: CopySpec; docs: any[] }> = [];

  // 1ª passada: carregar documentos de origem e sortear os novos _ids
  for (const spec of specs) {
    let query = spec.model.find(spec.filter(sourceKey)).lean();
    if (spec.sort) query = query.sort(spec.sort);
    if (spec.limit) query = query.limit(spec.limit);
    const docs: any[] = await query;
    for (const doc of docs) {
      idMap.set(String(doc._id), new mongoose.Types.ObjectId().toString());
    }
    perSpecDocs.push({ spec, docs });
  }

  // 2ª passada: clonar com _id novo, chave do novo ano e referências remapeadas
  const copied: Record<string, number> = {};
  for (const { spec, docs } of perSpecDocs) {
    if (docs.length === 0) { copied[spec.label] = 0; continue; }
    const clones = docs.map(doc => {
      const { _id, createdAt, updatedAt, __v, ...rest } = doc;
      const clone: any = deepRemap(rest, idMap);
      for (const field of TENANT_FIELDS) {
        if (clone[field] !== undefined && String(doc[field]) === sourceKey) clone[field] = targetKey;
      }
      clone._id = new mongoose.Types.ObjectId(idMap.get(String(_id)));
      if (spec.finalize) spec.finalize(clone, targetKey, targetYear);
      return clone;
    });
    const inserted = await spec.model.insertMany(clones, { ordered: false });
    copied[spec.label] = inserted.length;
  }

  // 3ª etapa: mover links de ponto (tokens preservados — QR codes continuam valendo)
  let movedLinks = 0;
  if (options.pontoLinks) {
    const schoolLinks = await SchoolPontoLink.updateMany({ schoolId: sourceKey }, { $set: { schoolId: targetKey } });
    movedLinks += schoolLinks.modifiedCount;

    const teacherLinks = await TeacherPontoLink.find({ schoolId: sourceKey });
    for (const link of teacherLinks) {
      const update: any = { schoolId: targetKey };
      if ((link as any).activeTimetableId && idMap.has(String((link as any).activeTimetableId))) {
        update.activeTimetableId = idMap.get(String((link as any).activeTimetableId));
      }
      await TeacherPontoLink.updateOne({ _id: link._id }, { $set: update });
      movedLinks++;
    }

    // Links individuais: só movem se a pessoa (professor/funcionário) foi importada
    const personLinks = await AttendanceLink.find({ schoolId: sourceKey });
    for (const link of personLinks) {
      const mappedPerson = idMap.get(String((link as any).personId));
      if (!mappedPerson) continue;
      await AttendanceLink.updateOne(
        { _id: link._id },
        { $set: { schoolId: targetKey, personId: mappedPerson } }
      );
      movedLinks++;
    }
  }

  return { copied, movedLinks };
}
