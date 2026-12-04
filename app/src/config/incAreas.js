/**
 * Catálogo oficial de Áreas de Trabajo / Etapas de Ruta para el módulo INC (INCIDENCIAS)
 * y asignación múltiple de responsables en ADMIN - ALMACENISTAS.
 */
export const INC_WORK_AREAS = [
  {
    key: 'RECOLECCION',
    label: 'RECOLECCIÓN',
    shortLabel: 'RECOLECCION',
    color: '#14b8a6',
    bg: 'rgba(20,184,166,0.16)',
    border: 'rgba(20,184,166,0.42)',
  },
  {
    key: 'ORDEN_PRODUCCION',
    label: 'ORDEN DE PRODUCCIÓN',
    shortLabel: 'ORDEN PROD.',
    color: '#f97316',
    bg: 'rgba(249,115,22,0.16)',
    border: 'rgba(249,115,22,0.42)',
  },
  {
    key: 'SURTIMIENTO',
    label: 'SURTIMIENTO',
    shortLabel: 'SURTIMIENTO',
    color: '#3b82f6',
    bg: 'rgba(59,130,246,0.16)',
    border: 'rgba(59,130,246,0.4)',
  },
  {
    key: 'AUDITORIA',
    label: 'AUDITORÍA',
    shortLabel: 'AUDITORIA',
    color: '#06b6d4',
    bg: 'rgba(6,182,212,0.16)',
    border: 'rgba(6,182,212,0.4)',
  },
  {
    key: 'BORDADO',
    label: 'BORDADO',
    shortLabel: 'BORDADO',
    color: '#8b5cf6',
    bg: 'rgba(139,92,246,0.16)',
    border: 'rgba(139,92,246,0.4)',
  },
  {
    key: 'SERIGRAFIA',
    label: 'SERIGRAFÍA',
    shortLabel: 'SERIGRAFIA',
    color: '#ec4899',
    bg: 'rgba(236,72,153,0.16)',
    border: 'rgba(236,72,153,0.4)',
  },
  {
    key: 'ARREGLOS',
    label: 'ARREGLOS',
    shortLabel: 'ARREGLOS',
    color: '#f59e0b',
    bg: 'rgba(245,158,11,0.16)',
    border: 'rgba(245,158,11,0.4)',
  },
  {
    key: 'EMPAQUE',
    label: 'EMPAQUE',
    shortLabel: 'EMPAQUE',
    color: '#10b981',
    bg: 'rgba(16,185,129,0.16)',
    border: 'rgba(16,185,129,0.4)',
  },
  {
    key: 'ASIGNAR_RUTA',
    label: 'ASIGNAR RUTA (ENTREGA LOCAL)',
    shortLabel: 'ASIGNAR RUTA',
    color: '#6366f1',
    bg: 'rgba(99,102,241,0.18)',
    border: 'rgba(99,102,241,0.45)',
  },
  {
    key: 'ENVIO_CLIENTE',
    label: 'ENVÍO / CLIENTE',
    shortLabel: 'CLIENTE (ENVIO)',
    color: '#ef4444',
    bg: 'rgba(239,68,68,0.16)',
    border: 'rgba(239,68,68,0.4)',
  },
]

export const INC_AREA_MAP = Object.fromEntries(INC_WORK_AREAS.map(a => [a.key, a]))

export const getIncAreaLabel = (key) => INC_AREA_MAP[key]?.label || key || '—'
export const getIncAreaShortLabel = (key) => INC_AREA_MAP[key]?.shortLabel || key || '—'

export const INC_CAUSE_PRESETS = [
  'DEFECTO DE COSTURA / CONFECCIÓN',
  'MANCHA / DAÑO EN TELA',
  'ERROR DE TALLA EN SURTIDO',
  'ERROR EN BORDADO / LOGO',
  'ERROR EN SERIGRAFÍA / ESTAMPADO',
  'FALTANTE EN PEDIDO',
  'PRENDA INCOMPLETA / ACCESORIO FALTANTE',
  'DAÑO EN TRANSPORTE / EMPAQUE',
]

// Formato estricto de QR completo: INC-<PEDIDO>-<SM_O_OP>-<CONSECUTIVO_O_ID>
export const STRICT_INC_QR_REGEX = /^INC-([A-Z0-9]+)-([A-Z0-9]+)-(\d{3,})$/
