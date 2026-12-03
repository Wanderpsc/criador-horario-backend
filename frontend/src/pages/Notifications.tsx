/**
 * Página de Notificações — lista completa para leitura
 * © 2025 Wander Pires Silva Coelho
 */

import { useEffect, useState } from 'react';
import { Bell, Check, AlertTriangle, Info, DollarSign, FileText, Zap, Trash2, RefreshCw } from 'lucide-react';
import api from '../lib/axios';
import toast from 'react-hot-toast';

interface Notification {
  _id: string;
  type: 'system' | 'payment' | 'license' | 'invoice' | 'update';
  title: string;
  message: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  read: boolean;
  actionUrl?: string;
  createdAt: string;
}

const PRIORITY_LABEL: Record<string, string> = {
  urgent: 'URGENTE', high: 'ALTA', medium: 'MÉDIA', low: 'BAIXA',
};

export default function Notifications() {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | 'unread'>('all');

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.get('/notifications');
      setNotifications(res.data.data || []);
    } catch {
      toast.error('Erro ao carregar notificações.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const markAsRead = async (id: string) => {
    try {
      await api.patch(`/notifications/${id}/read`);
      setNotifications(prev => prev.map(n => n._id === id ? { ...n, read: true } : n));
    } catch {
      toast.error('Erro ao marcar como lida.');
    }
  };

  const markAllAsRead = async () => {
    try {
      await api.patch('/notifications/mark-all-read');
      setNotifications(prev => prev.map(n => ({ ...n, read: true })));
      toast.success('Todas marcadas como lidas.');
    } catch {
      toast.error('Erro ao marcar notificações.');
    }
  };

  const remove = async (id: string) => {
    try {
      await api.delete(`/notifications/${id}`);
      setNotifications(prev => prev.filter(n => n._id !== id));
      toast.success('Notificação removida.');
    } catch {
      toast.error('Erro ao remover.');
    }
  };

  const getIcon = (type: string) => {
    switch (type) {
      case 'payment': return DollarSign;
      case 'license': return AlertTriangle;
      case 'invoice': return FileText;
      case 'update': return Zap;
      default: return Info;
    }
  };

  const getPriorityColor = (priority: string) => {
    switch (priority) {
      case 'urgent': return 'bg-red-100 text-red-700 border-red-300';
      case 'high': return 'bg-orange-100 text-orange-700 border-orange-300';
      case 'medium': return 'bg-blue-100 text-blue-700 border-blue-300';
      default: return 'bg-gray-100 text-gray-600 border-gray-300';
    }
  };

  const visible = filter === 'unread' ? notifications.filter(n => !n.read) : notifications;
  const unreadCount = notifications.filter(n => !n.read).length;

  return (
    <div className="max-w-4xl mx-auto py-8 px-4">
      <div className="flex items-center justify-between mb-6 flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <div className="p-3 bg-yellow-100 rounded-xl">
            <Bell size={28} className="text-yellow-600" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-gray-800">Notificações</h1>
            <p className="text-gray-500 text-sm">
              {unreadCount > 0 ? `${unreadCount} não lida(s)` : 'Você está em dia!'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={load} className="p-2 rounded-lg border border-gray-300 hover:bg-gray-50" title="Atualizar">
            <RefreshCw size={18} className={loading ? 'animate-spin text-blue-600' : 'text-gray-600'} />
          </button>
          <button
            onClick={() => setFilter(f => f === 'all' ? 'unread' : 'all')}
            className="px-3 py-2 rounded-lg border border-gray-300 text-sm font-medium hover:bg-gray-50"
          >
            {filter === 'all' ? 'Mostrar não lidas' : 'Mostrar todas'}
          </button>
          {unreadCount > 0 && (
            <button
              onClick={markAllAsRead}
              className="px-3 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 flex items-center gap-1"
            >
              <Check size={16} /> Marcar todas como lidas
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="text-center py-16 text-gray-500">Carregando notificações...</div>
      ) : visible.length === 0 ? (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-12 text-center text-gray-500">
          <Bell size={48} className="mx-auto mb-4 opacity-30" />
          <p className="font-medium">Nenhuma notificação {filter === 'unread' ? 'não lida' : ''}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {visible.filter(n => n._id).map(n => {
            const Icon = getIcon(n.type);
            return (
              <div
                key={n._id}
                className={`bg-white rounded-2xl shadow-sm border p-5 ${!n.read ? 'border-blue-300 bg-blue-50/50' : 'border-gray-100'}`}
              >
                <div className="flex gap-4">
                  <div className={`flex-shrink-0 w-11 h-11 rounded-xl border flex items-center justify-center ${getPriorityColor(n.priority)}`}>
                    <Icon size={22} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="font-bold text-gray-900">
                        {n.title}
                        {!n.read && <span className="ml-2 inline-block w-2 h-2 bg-blue-600 rounded-full align-middle" />}
                      </h3>
                      <span className={`flex-shrink-0 text-[10px] px-2 py-0.5 rounded-full font-bold border ${getPriorityColor(n.priority)}`}>
                        {PRIORITY_LABEL[n.priority] || n.priority}
                      </span>
                    </div>
                    <p className="text-sm text-gray-700 mt-1 whitespace-pre-wrap leading-relaxed">{n.message}</p>
                    <div className="flex items-center gap-3 mt-3 flex-wrap">
                      <span className="text-xs text-gray-400">
                        {new Date(n.createdAt).toLocaleDateString('pt-BR', {
                          day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
                        })}
                      </span>
                      {n.actionUrl && (
                        <a href={n.actionUrl} className="text-xs text-purple-600 hover:underline font-medium">Ver detalhes →</a>
                      )}
                      {!n.read && (
                        <button onClick={() => markAsRead(n._id)} className="text-xs text-blue-600 hover:underline font-medium flex items-center gap-1">
                          <Check size={13} /> Marcar como lida
                        </button>
                      )}
                      <button onClick={() => remove(n._id)} className="text-xs text-red-600 hover:underline font-medium flex items-center gap-1">
                        <Trash2 size={13} /> Apagar
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}