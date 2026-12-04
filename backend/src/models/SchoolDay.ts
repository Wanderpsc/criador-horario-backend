/**
 * Modelo de Dia Letivo
 * © 2025 Wander Pires Silva Coelho
 */

import mongoose, { Document, Schema } from 'mongoose';

// Horário especial do dia: aulas com minutos reduzidos/alterados, com justificativa.
// Também pode definir o funcionamento da escola no dia (para o ponto de funcionários).
export interface ISpecialSchedulePeriod {
  period: number;
  startTime: string;  // HH:mm
  endTime: string;    // HH:mm
  canceled?: boolean; // true = sem aula neste período
}

export interface ISpecialSchedule {
  reason: string; // justificativa obrigatória da mudança
  periods: ISpecialSchedulePeriod[];
  schoolOpenTime?: string;  // funcionamento p/ funcionários (opcional)
  schoolCloseTime?: string;
  createdByName?: string;
}

export interface ISchoolDay extends Document {
  schoolId: string;
  date: Date;
  dayType: 'regular' | 'saturday' | 'holiday' | 'recess';
  scheduleId?: string;
  isCompleted: boolean;
  notes?: string;
  followWeekday?: 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday';
  schoolYear?: number;
  specialSchedule?: ISpecialSchedule;
  createdAt: Date;
  updatedAt: Date;
}

const SchoolDaySchema = new Schema<ISchoolDay>(
  {
    schoolId: {
      type: String,
      required: true,
      index: true
    },
    date: {
      type: Date,
      required: true,
      index: true
    },
    dayType: {
      type: String,
      enum: ['regular', 'saturday', 'holiday', 'recess'],
      required: true,
      default: 'regular'
    },
    scheduleId: {
      type: String,
      required: false
    },
    isCompleted: {
      type: Boolean,
      default: false
    },
    notes: {
      type: String,
      required: false
    },
    followWeekday: {
      type: String,
      enum: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      required: false
    },
    schoolYear: {
      type: Number,
      index: true
    },
    specialSchedule: {
      type: new Schema<ISpecialSchedule>(
        {
          reason: { type: String, required: true },
          periods: [
            {
              period: { type: Number, required: true },
              startTime: { type: String, required: true },
              endTime: { type: String, required: true },
              canceled: { type: Boolean, default: false }
            }
          ],
          schoolOpenTime: { type: String, default: '' },
          schoolCloseTime: { type: String, default: '' },
          createdByName: { type: String, default: '' }
        },
        { _id: false }
      ),
      required: false
    }
  },
  {
    timestamps: true
  }
);

// Índice composto único para garantir um dia por data
SchoolDaySchema.index({ schoolId: 1, date: 1 }, { unique: true });

export default mongoose.model<ISchoolDay>('SchoolDay', SchoolDaySchema);
