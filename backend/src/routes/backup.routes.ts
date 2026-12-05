/**
 * Sistema Criador de Horário de Aula Escolar
 * © 2025 Wander Pires Silva Coelho - wanderpsc@gmail.com
 * Rotas de Gerenciamento de Backups
 */

import express from 'express';
import { auth as requireAuth, isPlatformAdmin } from '../middleware/auth';
import { AutoBackupService } from '../services/auto-backup.service';
import Backup from '../models/Backup';
import mongoose from 'mongoose';

const router = express.Router();

/**
 * GET /backups
 * Lista todos os backups (admin) ou backups do usuário (cliente)
 */
router.get('/', requireAuth, async (req: any, res: any) => {
  try {
    const userId = isPlatformAdmin(req.user) ? undefined : (req.user.realSchoolId || req.user.schoolId || req.user.id);
    const status = req.query.status as string | undefined;
    const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;

    const backups = await AutoBackupService.listBackups({
      userId,
      status,
      limit,
    });

    res.json({
      success: true,
      count: backups.length,
      backups,
    });
  } catch (error: any) {
    console.error('[Backup Routes] Erro ao listar backups:', error);
    res.status(500).json({
      success: false,
      message: 'Erro ao listar backups',
      error: error.message,
    });
  }
});

/**
 * GET /backups/statistics
 * Estatísticas gerais de backups (apenas admin)
 */
router.get('/statistics', requireAuth, async (req: any, res: any) => {
  try {
    if (!isPlatformAdmin(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Acesso negado. Apenas administradores podem acessar estatísticas.',
      });
    }

    const stats = await AutoBackupService.getStatistics();

    res.json({
      success: true,
      statistics: stats,
    });
  } catch (error: any) {
    console.error('[Backup Routes] Erro ao obter estatísticas:', error);
    res.status(500).json({
      success: false,
      message: 'Erro ao obter estatísticas',
      error: error.message,
    });
  }
});

/**
 * GET /backups/full-download
 * Baixa um backup COMPLETO (JSON) de todos os dados da escola, direto para o
 * computador de quem solicitou. Não depende do disco do servidor (que é
 * apagado a cada deploy no Render) — é o backup manual confiável.
 * - Cliente (escola): baixa os próprios dados.
 * - Admin da plataforma: pode informar ?clientId=<id da escola>.
 * - ?includePhotos=true inclui as fotos do ponto (arquivo fica bem maior).
 */
router.get('/full-download', requireAuth, async (req: any, res: any) => {
  try {
    let targetId = req.user.realSchoolId || req.user.schoolId || req.user.id;
    if (isPlatformAdmin(req.user) && req.query.clientId) {
      targetId = String(req.query.clientId);
    }
    const includePhotos = req.query.includePhotos === 'true';

    const db = mongoose.connection.db;
    if (!db) return res.status(500).json({ success: false, message: 'Banco indisponível.' });

    // Todas as coleções com dados da escola (ponto, RH, horários, calendário…)
    const collectionsToBackup = [
      'users', 'teachers', 'subjects', 'grades', 'classes', 'schedules',
      'timetables', 'generatedtimetables', 'teachersubjects', 'schooldays',
      'makeupsaturdays', 'saturdaymakeups', 'emergencyschedules',
      'teacherdebtrecords', 'teacherattendances', 'classpayments',
      'employees', 'employeeattendances', 'employeedocuments',
      'medicalcertificates', 'ferias', 'epicontrols',
      'attendancelinks', 'schoolpontolinks', 'teacherpontolinks',
      'substitutelinks', 'employeeinvitelinks', 'messages', 'notifications',
      'teacherpayments', 'paneltickers',
    ];
    // Campos sensíveis/pesados que nunca vão no arquivo
    const excludeProjection: Record<string, 0> = {
      password: 0,
      deviceSecretHash: 0,
      enrollmentTokenHash: 0,
      resetPasswordToken: 0,
    };
    if (!includePhotos) {
      Object.assign(excludeProjection, {
        photoData: 0,
        'punches.photoData': 0,
        'classes.photoData': 0,
        schoolEntryPhotoData: 0,
        schoolExitPhotoData: 0,
      });
    }

    const dump: any = {
      system: 'EduSync-PRO',
      exportedAt: new Date().toISOString(),
      schoolId: String(targetId),
      includePhotos,
      collections: {} as Record<string, any[]>,
    };

    let totalDocs = 0;
    for (const name of collectionsToBackup) {
      try {
        const exists = await db.listCollections({ name }).hasNext();
        if (!exists) continue;
        const query = name === 'users'
          ? { _id: new mongoose.Types.ObjectId(String(targetId)) }
          : {
              $or: [
                { userId: String(targetId) },
                { schoolId: String(targetId) },
                { school: String(targetId) },
              ],
            };
        const docs = await db.collection(name)
          .find(query, { projection: excludeProjection })
          .toArray();
        if (docs.length > 0) {
          dump.collections[name] = docs;
          totalDocs += docs.length;
        }
      } catch (colError) {
        console.warn(`[Backup] Erro ao exportar ${name}:`, colError);
      }
    }
    dump.totalDocuments = totalDocs;

    const school = await (await import('../models/User')).default
      .findById(targetId).select('schoolName name').lean() as any;
    const safeName = String(school?.schoolName || school?.name || 'escola')
      .normalize('NFD').replace(/[^\w\s-]/g, '').replace(/\s+/g, '_');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="backup-completo-${safeName}-${stamp}.json"`);
    res.send(JSON.stringify(dump));
  } catch (error: any) {
    console.error('[Backup Routes] Erro no backup completo:', error);
    res.status(500).json({ success: false, message: 'Erro ao gerar backup completo', error: error.message });
  }
});

/**
 * GET /backups/:id
 * Obtém detalhes de um backup específico
 */
router.get('/:id', requireAuth, async (req: any, res: any) => {
  try {
    const backup = await Backup.findById(req.params.id)
      .populate('userId', 'name email schoolName')
      .populate('restoredBy', 'name email');

    if (!backup) {
      return res.status(404).json({
        success: false,
        message: 'Backup não encontrado',
      });
    }

    // Verificar permissão
    if (!isPlatformAdmin(req.user) && backup.userId._id.toString() !== (req.user.realSchoolId || req.user.schoolId || req.user.id)) {
      return res.status(403).json({
        success: false,
        message: 'Acesso negado',
      });
    }

    res.json({
      success: true,
      backup,
    });
  } catch (error: any) {
    console.error('[Backup Routes] Erro ao obter backup:', error);
    res.status(500).json({
      success: false,
      message: 'Erro ao obter backup',
      error: error.message,
    });
  }
});

/**
 * POST /backups/restore/:id
 * Restaura um backup específico (apenas admin)
 */
router.post('/restore/:id', requireAuth, async (req: any, res: any) => {
  try {
    if (!isPlatformAdmin(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Acesso negado. Apenas administradores podem restaurar backups.',
      });
    }

    await AutoBackupService.restoreBackup(req.params.id, req.user.id);

    res.json({
      success: true,
      message: 'Backup restaurado com sucesso',
    });
  } catch (error: any) {
    console.error('[Backup Routes] Erro ao restaurar backup:', error);
    res.status(500).json({
      success: false,
      message: 'Erro ao restaurar backup',
      error: error.message,
    });
  }
});

/**
 * POST /backups/manual
 * Cria um backup manual (admin ou cliente)
 * Body (opcional para admin): { clientId: string }
 */
router.post('/manual', requireAuth, async (req: any, res: any) => {
  try {
    let targetUserId = req.user.realSchoolId || req.user.schoolId || req.user.id;

    // Se admin forneceu clientId, criar backup do cliente
    if (isPlatformAdmin(req.user) && req.body.clientId) {
      targetUserId = req.body.clientId;
    }

    await AutoBackupService.createLoginBackup(targetUserId);

    res.json({
      success: true,
      message: 'Backup manual iniciado com sucesso',
    });
  } catch (error: any) {
    console.error('[Backup Routes] Erro ao criar backup manual:', error);
    res.status(500).json({
      success: false,
      message: 'Erro ao criar backup manual',
      error: error.message,
    });
  }
});

/**
 * POST /backups/client/:clientId
 * Admin cria backup de um cliente específico
 */
router.post('/client/:clientId', requireAuth, async (req: any, res: any) => {
  try {
    if (!isPlatformAdmin(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Acesso negado. Apenas administradores podem criar backups de clientes.',
      });
    }

    await AutoBackupService.createLoginBackup(req.params.clientId);

    res.json({
      success: true,
      message: 'Backup do cliente iniciado com sucesso',
    });
  } catch (error: any) {
    console.error('[Backup Routes] Erro ao criar backup do cliente:', error);
    res.status(500).json({
      success: false,
      message: 'Erro ao criar backup do cliente',
      error: error.message,
    });
  }
});

/**
 * DELETE /backups/:id
 * Deleta um backup (apenas admin)
 */
router.delete('/:id', requireAuth, async (req: any, res: any) => {
  try {
    console.log('[Backup Routes] DELETE /backups/:id chamado');
    console.log('[Backup Routes] User:', req.user);
    console.log('[Backup Routes] Backup ID:', req.params.id);
    
    if (!isPlatformAdmin(req.user)) {
      console.log('[Backup Routes] Acesso negado - usuário não é admin');
      return res.status(403).json({
        success: false,
        message: 'Acesso negado. Apenas administradores podem deletar backups.',
      });
    }

    // Validar ObjectId
    if (!req.params.id || req.params.id.length !== 24) {
      console.log('[Backup Routes] ID inválido:', req.params.id);
      return res.status(400).json({
        success: false,
        message: 'ID de backup inválido',
      });
    }

    console.log('[Backup Routes] Chamando deleteBackup...');
    await AutoBackupService.deleteBackup(req.params.id);
    console.log('[Backup Routes] Backup deletado com sucesso');

    res.json({
      success: true,
      message: 'Backup deletado com sucesso',
    });
  } catch (error: any) {
    console.error('[Backup Routes] Erro ao deletar backup:', error);
    console.error('[Backup Routes] Stack trace:', error.stack);
    res.status(500).json({
      success: false,
      message: 'Erro ao deletar backup',
      error: error.message,
    });
  }
});

export default router;
