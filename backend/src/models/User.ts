import mongoose, { Document, Schema } from 'mongoose';
import bcrypt from 'bcryptjs';

export interface IUser extends Document {
  // Dados básicos
  name: string;
  email: string;
  password: string;
  role: 'admin' | 'super-admin' | 'school';
  
  // Dados da instituição
  schoolName?: string;
  cnpj?: string;
  phone?: string;
  website?: string;
  
  // Endereço
  address?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  country?: string;
  
  // Dados do responsável
  responsibleName?: string;
  responsibleCPF?: string;
  responsiblePhone?: string;
  responsibleEmail?: string;
  
  // Dados institucionais
  schoolType?: 'public' | 'private' | 'cooperative';
  numberOfStudents?: number;
  numberOfTeachers?: number;
  educationLevels?: string[]; // Ensino Fundamental, Médio, etc
  attendanceLocation?: {
    required: boolean;
    latitude?: number;
    longitude?: number;
    radiusMeters: number;
  };
  
  // Licenciamento
  school?: mongoose.Types.ObjectId; // ID da escola (para relacionamento)
  isActive?: boolean; // Status ativo/inativo
  licenseActive?: boolean; // Licença está ativa
  licenseKey?: string;
  plan?: string; // Plano contratado (basico/profissional)
  selectedPlan?: string; // ID do plano selecionado
  paymentStatus: 'pending' | 'paid' | 'expired' | 'cancelled';
  approvedByAdmin: boolean;
  licenseExpiryDate?: Date;
  maxUsers?: number;
  
  // Modelo de pagamento por uso (créditos)
  paymentModel: 'subscription' | 'pay-per-use';
  credits: number;
  totalTimetablesGenerated: number;
  
  // Termos e condições
  acceptedTerms: boolean;
  acceptedTermsDate?: Date;
  termsVersion?: string;
  privacyVersion?: string;
  copyrightAcknowledged: boolean;
  
  // Cabeçalho de Impressão
  printHeader?: {
    emblemBase64?: string;
    emblemBase64Right?: string;
    emblemSizeLeft?: number;
    emblemSizeRight?: number;
    line1?: string;
    line2?: string;
    line3?: string;
    line4?: string;
    line5?: string;
    line6?: string;
    line7?: string;
  };

  // Recuperação de senha
  resetPasswordToken?: string;
  resetPasswordExpire?: Date;
  
  // Observações administrativas
  adminNotes?: string;
  registrationStatus: 'pending' | 'approved' | 'rejected' | 'suspended';

  // Anos letivos (dados escopados por ano — ver utils/schoolYearTenant.ts)
  activeSchoolYear?: number;
  schoolYears?: number[];

  comparePassword(candidatePassword: string): Promise<boolean>;
  createdAt: Date;
  updatedAt: Date;
}

const userSchema = new Schema<IUser>(
  {
    // Dados básicos
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true, lowercase: true },
    password: { type: String, required: true },
    role: { type: String, enum: ['admin', 'super-admin', 'school'], default: 'school' },
    
    // Dados da instituição
    schoolName: { type: String },
    cnpj: { type: String },
    phone: { type: String },
    website: { type: String },
    
    // Endereço
    address: { type: String },
    city: { type: String },
    state: { type: String },
    zipCode: { type: String },
    country: { type: String, default: 'Brasil' },
    
    // Dados do responsável
    responsibleName: { type: String },
    responsibleCPF: { type: String },
    responsiblePhone: { type: String },
    responsibleEmail: { type: String },
    
    // Dados institucionais
    schoolType: { type: String, enum: ['public', 'private', 'cooperative'] },
    numberOfStudents: { type: Number },
    numberOfTeachers: { type: Number },
    educationLevels: [{ type: String }],
    attendanceLocation: {
      required: { type: Boolean, default: false },
      latitude: { type: Number },
      longitude: { type: Number },
      radiusMeters: { type: Number, default: 50, min: 10, max: 5000 },
    },
    
    // Licenciamento
    school: { type: Schema.Types.ObjectId, ref: 'User' },
    isActive: { type: Boolean, default: true },
    licenseActive: { type: Boolean, default: false },
    licenseKey: { type: String },
    plan: { type: String },
    selectedPlan: { type: String },
    paymentStatus: { type: String, enum: ['pending', 'paid', 'expired', 'cancelled'], default: 'pending' },
    approvedByAdmin: { type: Boolean, default: false },
    licenseExpiryDate: { type: Date },
    maxUsers: { type: Number, default: 1 },
    
    // Modelo de pagamento
    paymentModel: { type: String, enum: ['subscription', 'pay-per-use'], default: 'subscription' },
    credits: { type: Number, default: 0 },
    totalTimetablesGenerated: { type: Number, default: 0 },
    
    // Termos e condições
    acceptedTerms: { type: Boolean, default: false },
    acceptedTermsDate: { type: Date },
    termsVersion: { type: String },
    privacyVersion: { type: String },
    copyrightAcknowledged: { type: Boolean, default: false },
    
    // Cabeçalho de Impressão
    printHeader: {
      emblemBase64: { type: String },
      emblemBase64Right: { type: String },
      emblemSizeLeft: { type: Number },
      emblemSizeRight: { type: Number },
      line1: { type: String },
      line2: { type: String },
      line3: { type: String },
      line4: { type: String },
      line5: { type: String },
      line6: { type: String },
      line7: { type: String },
    },

    // Recuperação de senha
    resetPasswordToken: { type: String },
    resetPasswordExpire: { type: Date },
    
    // Administração
    adminNotes: { type: String },
    registrationStatus: { type: String, enum: ['pending', 'approved', 'rejected', 'suspended'], default: 'pending' },

    // Anos letivos (ver utils/schoolYearTenant.ts)
    activeSchoolYear: { type: Number },
    schoolYears: [{ type: Number }],
  },
  {
    timestamps: true,
  }
);

// Hash password before saving
userSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// Method to compare passwords
userSchema.methods.comparePassword = async function (candidatePassword: string): Promise<boolean> {
  return await bcrypt.compare(candidatePassword, this.password);
};

export default mongoose.model<IUser>('User', userSchema);
