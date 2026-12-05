/**
 * Ano letivo como dimensão dos dados (chave de posse por ano).
 * © 2025 Wander Pires Silva Coelho
 *
 * Cada escola tem um "ano letivo ativo" (User.activeSchoolYear). Os dados do
 * ano-base (2026, dados históricos) usam a chave original da escola
 * (schoolId puro). Anos novos usam a chave composta `<schoolId>__Y<ano>`, que
 * o middleware auth injeta em req.user.schoolId — assim TODAS as rotas que
 * filtram por schoolId passam a enxergar somente os dados do ano ativo, e um
 * ano novo nasce em branco sem precisar alterar as consultas.
 *
 * O schoolId REAL (para licença, cobrança, usuários, perfil) fica em
 * req.user.realSchoolId.
 */
import User from '../models/User';

/** Ano-base: dados criados antes do recurso de anos letivos (chave sem sufixo). */
export const BASE_SCHOOL_YEAR = 2026;

const YEAR_SUFFIX = /__Y(\d{4})$/;

/** Chave de posse dos dados de uma escola em um ano letivo. */
export function yearTenantKey(realSchoolId: string, year?: number | null): string {
  if (!year || Number(year) === BASE_SCHOOL_YEAR) return realSchoolId;
  return `${realSchoolId}__Y${year}`;
}

/** Decompõe uma chave de posse em escola real + ano letivo. */
export function parseTenantKey(tenantKey: string): { realSchoolId: string; year: number } {
  const match = tenantKey.match(YEAR_SUFFIX);
  if (!match) return { realSchoolId: tenantKey, year: BASE_SCHOOL_YEAR };
  return { realSchoolId: tenantKey.replace(YEAR_SUFFIX, ''), year: Number(match[1]) };
}

// Cache do ano ativo por escola (evita uma consulta extra a cada requisição)
const CACHE_TTL_MS = 30 * 1000;
const activeYearCache = new Map<string, { year: number; at: number }>();

export function clearActiveYearCache(realSchoolId?: string): void {
  if (realSchoolId) activeYearCache.delete(realSchoolId);
  else activeYearCache.clear();
}

/** Ano letivo ativo da escola (com cache de 30s). */
export async function getActiveSchoolYear(realSchoolId: string): Promise<number> {
  const cached = activeYearCache.get(realSchoolId);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.year;
  let year = BASE_SCHOOL_YEAR;
  try {
    const user = await User.findById(realSchoolId).select('activeSchoolYear').lean() as any;
    if (user?.activeSchoolYear) year = Number(user.activeSchoolYear);
  } catch {
    // id inválido ou erro de banco: assume ano-base (dados legados)
  }
  activeYearCache.set(realSchoolId, { year, at: Date.now() });
  return year;
}
