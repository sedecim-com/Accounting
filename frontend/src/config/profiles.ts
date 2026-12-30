export type UserProfileId =
  | 'completo'
  | 'capturista'
  | 'configurador'
  | 'ingesta_ocr'
  | 'autorizador'
  | 'ejecutivo'
  | 'consejo';

export interface UserProfileSpec {
  id: UserProfileId;
  numberLabel: string;
  shortName: string;
  title: string;
  subtitle: string;
  homeRoute: string;
  badgeColor: 'primary' | 'secondary' | 'info' | 'success' | 'warning' | 'error' | 'default';
  readOnly: boolean;
  hasCredentials: boolean;
  canApprove: boolean;
  canEditRules: boolean;
  canManualEntry: boolean;
  canUploadOcr: boolean;
  allowedPaths: string[]; // empty => all paths allowed
  highlights: string[];
}

export const USER_PROFILES: UserProfileSpec[] = [
  {
    id: 'capturista',
    numberLabel: 'Perfil 1',
    shortName: 'Captura Manual',
    title: 'Operativo · Captura Manual de Pólizas',
    subtitle: 'Alta rápida de pólizas multi-línea con plantillas contables, calculadora de IVA y borradores.',
    homeRoute: '/perfil/capturista',
    badgeColor: 'info',
    readOnly: false,
    hasCredentials: false,
    canApprove: false,
    canEditRules: false,
    canManualEntry: true,
    canUploadOcr: false,
    allowedPaths: ['/perfil/capturista', '/contabilidad', '/comercial', '/activos', '/conocimiento/fichas', '/conocimiento/ficha', '/conocimiento/doc', '/perfiles'],
    highlights: [
      'Editor inline de pólizas multi-línea con plantillas de 1 clic y cuadre automático',
      'Catálogo de cuentas SAT y gestión de facturas CxC/CxP en borrador',
      'Sin acceso a credenciales SAT/PAC ni autorización definitiva (4 ojos)',
    ],
  },
  {
    id: 'configurador',
    numberLabel: 'Perfil 2',
    shortName: 'Autoclasificación',
    title: 'Operativo · Configuración de Autoclasificación Bulk',
    subtitle: 'Configura reglas, precedentes y parámetros sobre las descargas automáticas en bulk para aprobación.',
    homeRoute: '/perfil/configurador',
    badgeColor: 'secondary',
    readOnly: false,
    hasCredentials: false,
    canApprove: false,
    canEditRules: true,
    canManualEntry: false,
    canUploadOcr: false,
    allowedPaths: ['/perfil/configurador', '/fiscal', '/bancos', '/asistencia-ia', '/conocimiento/guias', '/conocimiento/fichas', '/conocimiento/ficha', '/conocimiento/doc', '/herramientas/cli', '/perfiles'],
    highlights: [
      'Panel de lotes descargados en bulk y cobertura automática por reglas',
      'Alta y simulación de reglas XML/bancarias turnadas al Perfil 4 para autorización',
      'Acceso directo a las 153 políticas configurables y precedentes de la firma',
    ],
  },
  {
    id: 'ingesta_ocr',
    numberLabel: 'Perfil 3',
    shortName: 'Ingesta PDF / OCR',
    title: 'Operativo · Ingesta de PDFs, Estados de Cuenta y OCR',
    subtitle: 'Sube PDFs bancarios y documentos no automáticos para lectura OCR y clasificación según reglas vigentes.',
    homeRoute: '/perfil/ingesta-ocr',
    badgeColor: 'warning',
    readOnly: false,
    hasCredentials: false,
    canApprove: false,
    canEditRules: false,
    canManualEntry: false,
    canUploadOcr: true,
    allowedPaths: ['/perfil/ingesta-ocr', '/bancos', '/fiscal', '/conocimiento/fichas', '/conocimiento/ficha', '/conocimiento/doc', '/perfiles'],
    highlights: [
      'Carga múltiple de estados de cuenta PDF, comprobantes e imágenes para OCR',
      'Revisión de campos detectados con aplicación automática de reglas del Perfil 2',
      'Envío directo a la cola de autorización del Perfil 4 (nunca impacta mayor solo)',
    ],
  },
  {
    id: 'autorizador',
    numberLabel: 'Perfil 4',
    shortName: 'Autorizador y Llaves',
    title: 'Autorizador Único · Credenciales y Puerta de 4 Ojos',
    subtitle: 'Único titular de credenciales (e.firma, CSD, PAC, API); revisa y autoriza decisiones de los Perfiles 2 y 3.',
    homeRoute: '/perfil/autorizador',
    badgeColor: 'error',
    readOnly: false,
    hasCredentials: true,
    canApprove: true,
    canEditRules: true,
    canManualEntry: true,
    canUploadOcr: false,
    allowedPaths: ['/perfil/autorizador', '/asistencia-ia', '/contabilidad', '/fiscal', '/bancos', '/nomina', '/administracion', '/ajustes', '/conocimiento/cobertura', '/conocimiento/ficha', '/conocimiento/doc', '/perfiles'],
    highlights: [
      'Bandeja unificada de aprobaciones 4 ojos: reglas del Perfil 2, lotes OCR del Perfil 3 e IA',
      'Acceso exclusivo a bóveda de credenciales SAT/PAC, tokens API, webhooks y cierre definitivo',
      'Bitácora de auditoría de cada aprobación o rechazo con motivo obligatorio',
    ],
  },
  {
    id: 'ejecutivo',
    numberLabel: 'Perfil 5',
    shortName: 'Ejecutivo / Auditor',
    title: 'Ejecutivo · Revisión Financiera y Auditoría Forense',
    subtitle: 'Solo lectura: revisa estados financieros y audita pólizas, transacciones bancarias, CFDI y bitácora.',
    homeRoute: '/perfil/ejecutivo',
    badgeColor: 'primary',
    readOnly: true,
    hasCredentials: false,
    canApprove: false,
    canEditRules: false,
    canManualEntry: false,
    canUploadOcr: false,
    allowedPaths: ['/perfil/ejecutivo', '/informes', '/', '/conocimiento/cobertura', '/conocimiento/ficha', '/conocimiento/doc', '/perfiles'],
    highlights: [
      'Modo estricto Solo Lectura sin botones de alteración contable',
      'Rastreador de auditoría cruzado: pólizas, Libro Mayor, CFDI (UUID/PUE/PPD) y bancos',
      'Verificación de integridad criptográfica y exportación de papeles de auditoría',
    ],
  },
  {
    id: 'consejo',
    numberLabel: 'Perfil 6',
    shortName: 'Consejo Admin.',
    title: 'Consejo de Administración · Board Pack y Hallazgos',
    subtitle: 'Estados financieros ejecutivos, semáforo de hallazgos de riesgo y operaciones materiales del periodo.',
    homeRoute: '/perfil/consejo',
    badgeColor: 'success',
    readOnly: true,
    hasCredentials: false,
    canApprove: false,
    canEditRules: false,
    canManualEntry: false,
    canUploadOcr: false,
    allowedPaths: ['/perfil/consejo', '/informes', '/', '/perfiles'],
    highlights: [
      'Vista Board Pack sin jerga operativa: rentabilidad, caja, liquidez y tendencias',
      'Semáforo en vivo de hallazgos sobre estados financieros (cierre, VNR, IVA PPD, cartera)',
      'Operaciones relevantes del periodo y exportación de informe de Consejo',
    ],
  },
  {
    id: 'completo',
    numberLabel: 'Todos',
    shortName: 'Consola Completa',
    title: 'Consola Completa · Operación, Obsidian, API y CLI',
    subtitle: 'Acceso sin filtros a los 10 dominios, los 364 MNE-FUN, 191 endpoints REST y 378 comandos CLI.',
    homeRoute: '/',
    badgeColor: 'default',
    readOnly: false,
    hasCredentials: true,
    canApprove: true,
    canEditRules: true,
    canManualEntry: true,
    canUploadOcr: true,
    allowedPaths: [],
    highlights: [
      'Acceso total a los 10 dominios operativos y herramientas técnicas del repositorio',
      'Réplica completa del vault Obsidian (mapa, fichas, guías, grafo y validación)',
      'Ideal para arquitectura, pruebas integrales e ingeniería contable',
    ],
  },
];

export const getProfileById = (id: UserProfileId): UserProfileSpec =>
  USER_PROFILES.find((p) => p.id === id) ?? USER_PROFILES[USER_PROFILES.length - 1];

/**
 * SECURITY: Checks whether `pathname` is permitted under the active UI workspace profile.
 * An empty `allowedPaths` list (only `completo`) permits all routes.
 * Note: Server-side RBAC/SoD in Mnemosyne API (`requirePermission`, `assertEntityAccess`)
 * remains the authoritative enforcement boundary in live mode.
 */
export function isPathAllowedForProfile(profile: UserProfileSpec, pathname: string): boolean {
  if (profile.allowedPaths.length === 0) return true;
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return profile.allowedPaths.some((allowed) => {
    const cleanAllowed = allowed.replace(/\/+$/, '') || '/';
    if (cleanAllowed === '/') return normalized === '/';
    return normalized === cleanAllowed || normalized.startsWith(`${cleanAllowed}/`);
  });
}
