/**
 * Banderas de configuración (Feature Flags) de la aplicación.
 *
 * Los módulos reservados para desarrollo futuro permanecen deshabilitados
 * por defecto (`false`) para que ningún usuario pueda visualizarlos ni acceder a ellos.
 *
 * Para reactivar KANBAN en el futuro (reversible sin tocar componentes):
 *  - Desarrollo local: crear `app/.env.local` con `VITE_ENABLE_KANBAN=true`
 *  - Producción (GitHub Actions): configurar la variable de repositorio
 *    `VITE_ENABLE_KANBAN=true` (o cambiar el valor por defecto aquí).
 */
export const FEATURE_FLAGS = {
  KANBAN_ENABLED: import.meta.env.VITE_ENABLE_KANBAN === 'true',
}

export const KANBAN_PERMISSION_KEYS = [
  'kanban',
  'kanban_view',
  'kanban_edit',
  'kanban_authorize_planning',
  'admin_kanban',
]
