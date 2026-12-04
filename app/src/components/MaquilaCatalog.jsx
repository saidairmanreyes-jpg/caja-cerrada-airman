import { useState, useEffect, useCallback, useMemo } from 'react'
import { supabase } from '../supabaseClient'
import { db } from '../firebase'
import { doc, onSnapshot, setDoc } from 'firebase/firestore'
import * as XLSX from 'xlsx'
import {
  Search, Plus, Pencil, Trash2, Download, Upload, X, CheckCircle, Ban, Package, Layers, Tag
} from 'lucide-react'

const UNIT_PRESETS = ['KGS', 'Pzas', 'Mts', 'Rollo', 'Cono', 'Caja']

const inputStyle = {
  background: 'rgba(15,23,42,0.75)',
  border: '1px solid rgba(255,255,255,0.12)',
  borderRadius: '0.75rem',
  padding: '0.7rem 0.95rem',
  color: 'white',
  outline: 'none',
  width: '100%',
  boxSizing: 'border-box',
  fontSize: '0.85rem',
  fontWeight: 700,
}

const btnBase = {
  padding: '0.68rem 1.2rem',
  borderRadius: '0.75rem',
  border: 'none',
  color: 'white',
  fontWeight: 900,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '0.45rem',
  justifyContent: 'center',
  fontSize: '0.76rem',
  textTransform: 'uppercase',
  transition: 'all 0.15s',
}

const normalizeCategory = (cat) => {
  const c = String(cat || '').trim().toUpperCase()
  if (c.includes('TELA')) return 'TELA'
  if (c.includes('AVIO') || c.includes('AVÍO')) return 'AVIO'
  return ''
}

export default function MaquilaCatalog() {
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [hasIsActiveCol, setHasIsActiveCol] = useState(false)
  const [inactiveMap, setInactiveMap] = useState({})

  // Filtros y búsqueda
  const [typeFilter, setTypeFilter] = useState('ALL') // 'ALL' | 'TELA' | 'AVIO' | 'INACTIVE' | 'UNCAT'
  const [searchTerm, setSearchTerm] = useState('')
  const [feedback, setFeedback] = useState(null)

  // Modal Agregar / Editar
  const [showFormModal, setShowFormModal] = useState(false)
  const [editingItem, setEditingItem] = useState(null)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [formData, setFormData] = useState({
    category: 'TELA',
    internal_code: '',
    short_description: '',
    unit_of_measure: 'KGS',
    model: 'SN',
    is_active: true,
  })

  // Modal Carga Masiva Excel
  const [showUploadModal, setShowUploadModal] = useState(false)
  const [uploading, setUploading] = useState(false)

  const notifyCatalogChanged = () => {
    window.dispatchEvent(new CustomEvent('maquila_catalog_updated'))
  }

  const showBanner = (type, text) => {
    setFeedback({ type, text })
    setTimeout(() => {
      setFeedback(prev => (prev?.text === text ? null : prev))
    }, 5000)
  }

  const fetchCatalog = useCallback(async () => {
    setLoading(true)
    try {
      const { data, error } = await supabase
        .from('maquila_catalog')
        .select('*')
        .order('short_description', { ascending: true })

      if (error) throw error
      const rows = data || []
      setItems(rows)
      if (rows.length > 0 && Object.prototype.hasOwnProperty.call(rows[0], 'is_active')) {
        setHasIsActiveCol(true)
      }
    } catch (err) {
      showBanner('error', 'Error cargando catálogo: ' + err.message)
    } finally {
      setLoading(false)
    }
  }, [])

  // Escuchar cambios en Supabase + mapa de inactivos en Firestore (respaldo inmediato si falta columna is_active)
  useEffect(() => {
    fetchCatalog()

    const channel = supabase
      .channel('maquila_catalog_admin_realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'maquila_catalog' }, fetchCatalog)
      .subscribe()

    const unsubStatus = onSnapshot(
      doc(db, 'config', 'maquila_catalog_status'),
      (snap) => {
        if (snap.exists()) {
          setInactiveMap(snap.data()?.inactive_ids || {})
        } else {
          setInactiveMap({})
        }
      },
      () => {}
    )

    return () => {
      supabase.removeChannel(channel)
      unsubStatus()
    }
  }, [fetchCatalog])

  const isItemActive = useCallback((item) => {
    if (hasIsActiveCol && typeof item.is_active === 'boolean') {
      return item.is_active
    }
    return !inactiveMap[item.id]
  }, [hasIsActiveCol, inactiveMap])

  const persistActiveFlag = async (itemId, nextActive) => {
    // 1. Intentar guardar directamente en Supabase si existe columna is_active
    let updatedInSupabase = false
    if (hasIsActiveCol) {
      const { error } = await supabase
        .from('maquila_catalog')
        .update({ is_active: nextActive })
        .eq('id', itemId)
      if (!error) {
        updatedInSupabase = true
      }
    } else {
      // Probar si el usuario ya agregó la columna en Supabase
      const { error } = await supabase
        .from('maquila_catalog')
        .update({ is_active: nextActive })
        .eq('id', itemId)
      if (!error) {
        setHasIsActiveCol(true)
        updatedInSupabase = true
      }
    }

    // 2. Mantener sincronizado el mapa de inactivos en Firestore (garantiza funcionamiento inmediato sin SQL manual)
    const nextMap = { ...inactiveMap }
    if (nextActive) {
      delete nextMap[itemId]
    } else {
      nextMap[itemId] = true
    }
    await setDoc(
      doc(db, 'config', 'maquila_catalog_status'),
      { inactive_ids: nextMap, updated_at: new Date().toISOString() },
      { merge: true }
    )
    setInactiveMap(nextMap)

    if (updatedInSupabase) {
      await fetchCatalog()
    }
    notifyCatalogChanged()
  }

  // Estadísticas KPI
  const stats = useMemo(() => {
    let total = items.length
    let telasActive = 0
    let aviosActive = 0
    let inactiveCount = 0
    let uncategorizedCount = 0

    items.forEach(item => {
      const active = isItemActive(item)
      const norm = normalizeCategory(item.category)
      if (!active) {
        inactiveCount++
      } else if (norm === 'TELA') {
        telasActive++
      } else if (norm === 'AVIO') {
        aviosActive++
      }
      if (!norm) uncategorizedCount++
    })

    return { total, activeTotal: total - inactiveCount, telasActive, aviosActive, inactiveCount, uncategorizedCount }
  }, [items, isItemActive])

  // Filtrado instantáneo
  const filteredItems = useMemo(() => {
    const q = searchTerm.trim().toLowerCase()
    return items.filter(item => {
      const active = isItemActive(item)
      const norm = normalizeCategory(item.category)

      if (typeFilter === 'TELA' && norm !== 'TELA') return false
      if (typeFilter === 'AVIO' && norm !== 'AVIO') return false
      if (typeFilter === 'INACTIVE' && active) return false
      if (typeFilter === 'UNCAT' && norm !== '') return false

      if (!q) return true
      return (
        String(item.internal_code || '').toLowerCase().includes(q) ||
        String(item.short_description || '').toLowerCase().includes(q) ||
        String(item.model || '').toLowerCase().includes(q) ||
        String(item.unit_of_measure || '').toLowerCase().includes(q) ||
        String(item.category || '').toLowerCase().includes(q)
      )
    })
  }, [items, typeFilter, searchTerm, isItemActive])

  const openCreateModal = (defaultCat = 'TELA') => {
    const cat = defaultCat === 'AVIO' ? 'AVIO' : 'TELA'
    setEditingItem(null)
    setFormError('')
    setFormData({
      category: cat,
      internal_code: '',
      short_description: '',
      unit_of_measure: cat === 'TELA' ? 'KGS' : 'Pzas',
      model: 'SN',
      is_active: true,
    })
    setShowFormModal(true)
  }

  const openEditModal = (item) => {
    const norm = normalizeCategory(item.category) || 'TELA'
    setEditingItem(item)
    setFormError('')
    setFormData({
      category: norm,
      internal_code: item.internal_code || '',
      short_description: item.short_description || '',
      unit_of_measure: item.unit_of_measure || (norm === 'TELA' ? 'KGS' : 'Pzas'),
      model: item.model || 'SN',
      is_active: isItemActive(item),
    })
    setShowFormModal(true)
  }

  const handleSaveItem = async (e) => {
    e.preventDefault()
    setFormError('')

    const cleanCode = formData.internal_code.trim().toUpperCase()
    const cleanDesc = formData.short_description.trim().toUpperCase()
    const cleanCat = normalizeCategory(formData.category)
    const cleanUnit = formData.unit_of_measure.trim() || (cleanCat === 'TELA' ? 'KGS' : 'Pzas')
    const cleanModel = formData.model.trim().toUpperCase() || 'SN'

    if (!cleanCat) {
      setFormError('Selecciona el tipo de insumo (TELA o AVIO).')
      return
    }
    if (!cleanCode) {
      setFormError('El Código ERP / Interno es obligatorio.')
      return
    }
    if (!cleanDesc) {
      setFormError('La Descripción / Nombre del producto es obligatoria.')
      return
    }

    // Validación anti-duplicados por código
    const duplicate = items.find(
      it =>
        String(it.internal_code || '').trim().toUpperCase() === cleanCode &&
        (!editingItem || it.id !== editingItem.id)
    )
    if (duplicate) {
      setFormError(`Ya existe un producto con el código "${cleanCode}": ${duplicate.short_description} (${duplicate.category || 'SIN TIPO'}).`)
      return
    }

    setSaving(true)
    try {
      const basePayload = {
        internal_code: cleanCode,
        short_description: cleanDesc,
        category: cleanCat,
        unit_of_measure: cleanUnit,
        model: cleanModel,
      }

      const payloadWithActive = hasIsActiveCol
        ? { ...basePayload, is_active: formData.is_active }
        : basePayload

      if (editingItem) {
        const { error } = await supabase
          .from('maquila_catalog')
          .update(payloadWithActive)
          .eq('id', editingItem.id)

        if (error) throw error

        await persistActiveFlag(editingItem.id, formData.is_active)
        await fetchCatalog()
        notifyCatalogChanged()
        showBanner('success', `✅ Insumo "${cleanCode} — ${cleanDesc}" actualizado y sincronizado con MAQUILA - CAPTURA.`)
      } else {
        const { data: inserted, error } = await supabase
          .from('maquila_catalog')
          .insert([payloadWithActive])
          .select()

        if (error) throw error

        const newId = inserted?.[0]?.id
        if (newId && !formData.is_active) {
          await persistActiveFlag(newId, false)
        }
        await fetchCatalog()
        notifyCatalogChanged()
        showBanner('success', `✅ Nuevo insumo "${cleanCode} — ${cleanDesc}" (${cleanCat}) agregado y disponible en MAQUILA - CAPTURA.`)
      }

      setShowFormModal(false)
      setEditingItem(null)
    } catch (err) {
      setFormError('Error al guardar en catálogo: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  const handleToggleStatus = async (item) => {
    const current = isItemActive(item)
    const nextActive = !current
    try {
      await persistActiveFlag(item.id, nextActive)
      showBanner(
        'info',
        nextActive
          ? `✅ "${item.internal_code} — ${item.short_description}" reactivado en MAQUILA - CAPTURA.`
          : `⏸️ "${item.internal_code} — ${item.short_description}" desactivado (ya no aparecerá en Captura; historial conservado).`
      )
    } catch (err) {
      showBanner('error', 'Error cambiando estatus: ' + err.message)
    }
  }

  const handleDeleteItem = async (item) => {
    const confirmed = window.confirm(
      `¿Eliminar definitivamente el insumo?\n\n• Código: ${item.internal_code}\n• Descripción: ${item.short_description}\n• Tipo: ${item.category || 'SIN TIPO'}\n\nSi deseas conservar el registro oculto en Captura, puedes usar el botón DESACTIVAR en su lugar.`
    )
    if (!confirmed) return

    try {
      const { error } = await supabase
        .from('maquila_catalog')
        .delete()
        .eq('id', item.id)

      if (error) {
        // Si tiene llave foránea en maquila_consumptions, ofrecer desactivación segura
        const msg = String(error.message || '').toLowerCase()
        if (msg.includes('foreign key') || msg.includes('violates') || error.code === '23503') {
          const fallbackDeactivate = window.confirm(
            `El código "${item.internal_code}" ya tiene consumos registrados en el historial de Maquila y no puede borrarse físicamente para no romper la auditoría.\n\n¿Deseas DESACTIVARLO ahora para que deje de aparecer en MAQUILA - CAPTURA?`
          )
          if (fallbackDeactivate) {
            await persistActiveFlag(item.id, false)
            showBanner('info', `⏸️ "${item.internal_code}" fue desactivado de forma segura (oculto en Captura, historial protegido).`)
          }
          return
        }
        throw error
      }

      // Limpiar del mapa de inactivos si existía
      if (inactiveMap[item.id]) {
        const nextMap = { ...inactiveMap }
        delete nextMap[item.id]
        await setDoc(
          doc(db, 'config', 'maquila_catalog_status'),
          { inactive_ids: nextMap, updated_at: new Date().toISOString() },
          { merge: true }
        )
      }

      await fetchCatalog()
      notifyCatalogChanged()
      showBanner('success', `🗑️ Insumo "${item.internal_code} — ${item.short_description}" eliminado del catálogo.`)
    } catch (err) {
      showBanner('error', 'Error al eliminar: ' + err.message)
    }
  }

  // Carga masiva desde Excel
  const handleExcelUpload = (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setUploading(true)

    const reader = new FileReader()
    reader.onload = async (evt) => {
      try {
        const bstr = evt.target.result
        const wb = XLSX.read(bstr, { type: 'binary' })
        const wsName =
          wb.SheetNames.find(n => n.toUpperCase().includes('BASE DATOS') || n.toUpperCase().includes('CATALOGO')) ||
          wb.SheetNames[0]
        const ws = wb.Sheets[wsName]
        const rawRows = XLSX.utils.sheet_to_json(ws)

        const rowsToUpsert = []
        for (const row of rawRows) {
          const norm = {}
          for (const key in row) {
            norm[key.trim().toUpperCase()] = row[key]
          }

          const sDesc = norm['DESCRIPCION CORTA'] || norm['DESCRIPCIÓN CORTA'] || norm['DESCRIPCION'] || norm['DESCRIPCIÓN']
          const code = norm['CODIGO ERP'] || norm['CÓDIGO ERP'] || norm['CODIGO'] || norm['CÓDIGO']
          const catRaw = norm['CATEGORIA'] || norm['CATEGORÍA'] || norm['TIPO'] || norm['CAT'] || norm['CAT.']
          const umed = norm['U MEDIDA'] || norm['U. MEDIDA'] || norm['U. MED'] || norm['UMED'] || norm['UNIDAD']
          const mod = norm['MODELO']

          if (sDesc && code) {
            const cat = normalizeCategory(catRaw) || String(catRaw || '').trim().toUpperCase()
            rowsToUpsert.push({
              internal_code: code.toString().trim().toUpperCase(),
              short_description: sDesc.toString().trim().toUpperCase(),
              category: cat || 'AVIO',
              unit_of_measure: (umed || (cat === 'TELA' ? 'KGS' : 'Pzas')).toString().trim(),
              model: (mod || 'SN').toString().trim().toUpperCase(),
            })
          }
        }

        if (rowsToUpsert.length === 0) {
          showBanner('error', 'No se detectaron filas válidas en el Excel. Verifica los encabezados requeridos.')
          return
        }

        const { error } = await supabase
          .from('maquila_catalog')
          .upsert(rowsToUpsert, { onConflict: 'internal_code,short_description', ignoreDuplicates: true })

        if (error) throw error
        await fetchCatalog()
        notifyCatalogChanged()
        setShowUploadModal(false)
        showBanner('success', `✅ Catálogo actualizado con ${rowsToUpsert.length} registros importados desde Excel.`)
      } catch (err) {
        showBanner('error', 'Error procesando Excel: ' + err.message)
      } finally {
        setUploading(false)
        e.target.value = null
      }
    }
    reader.readAsBinaryString(file)
  }

  // Exportar Excel / CSV
  const handleExport = (format = 'excel') => {
    const source = filteredItems.length > 0 ? filteredItems : items
    if (source.length === 0) {
      showBanner('error', 'No hay registros en el catálogo para exportar.')
      return
    }

    const rows = source.map(it => ({
      'CODIGO ERP': it.internal_code || '',
      'DESCRIPCION CORTA': it.short_description || '',
      'CATEGORIA': it.category || '',
      'U MEDIDA': it.unit_of_measure || '',
      'MODELO': it.model || 'SN',
      'ESTATUS': isItemActive(it) ? 'ACTIVO' : 'INACTIVO',
    }))

    const dateTag = new Date().toISOString().slice(0, 10)
    const ws = XLSX.utils.json_to_sheet(rows)
    ws['!cols'] = [{ wch: 18 }, { wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 18 }, { wch: 12 }]

    if (format === 'excel') {
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'CATALOGO')
      XLSX.writeFile(wb, `Catalogo_Maquila_Avios_Telas_${dateTag}.xlsx`)
    } else {
      const csv = XLSX.utils.sheet_to_csv(ws)
      const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' })
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.setAttribute('download', `Catalogo_Maquila_Avios_Telas_${dateTag}.csv`)
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>

      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <h1 style={{ fontSize: '1.9rem', fontWeight: 900, color: 'white', textTransform: 'uppercase', margin: 0, lineHeight: 1.1 }}>
            CATÁLOGO DE <span style={{ color: '#38bdf8' }}>INSUMOS (AVÍOS / TELA)</span>
          </h1>
          <p style={{ color: '#64748b', fontSize: '0.82rem', marginTop: '0.35rem', fontWeight: 700, textTransform: 'uppercase' }}>
            ADMINISTRA LOS PRODUCTOS ACTIVOS DISPONIBLES EN TIEMPO REAL PARA MAQUILA - CAPTURA.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => openCreateModal(typeFilter === 'AVIO' ? 'AVIO' : 'TELA')}
            style={{ ...btnBase, background: 'linear-gradient(135deg, #0ea5e9, #2563eb)', boxShadow: '0 4px 14px rgba(14,165,233,0.35)' }}
          >
            <Plus size={16} /> AGREGAR INSUMO
          </button>

          <button
            type="button"
            onClick={() => setShowUploadModal(true)}
            style={{ ...btnBase, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', color: '#e2e8f0' }}
          >
            <Upload size={15} /> {uploading ? 'SUBIENDO...' : 'IMPORTAR EXCEL'}
          </button>

          <button
            type="button"
            onClick={() => handleExport('excel')}
            style={{ ...btnBase, background: 'rgba(34,197,94,0.14)', border: '1px solid rgba(34,197,94,0.35)', color: '#4ade80' }}
          >
            <Download size={15} /> EXCEL
          </button>

          <button
            type="button"
            onClick={() => handleExport('csv')}
            style={{ ...btnBase, background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.1)', color: '#94a3b8' }}
          >
            CSV
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div style={{
          padding: '0.85rem 1.2rem',
          borderRadius: '0.9rem',
          fontSize: '0.82rem',
          fontWeight: 800,
          background: feedback.type === 'error' ? 'rgba(239,68,68,0.14)' : feedback.type === 'info' ? 'rgba(56,189,248,0.14)' : 'rgba(34,197,94,0.14)',
          border: `1px solid ${feedback.type === 'error' ? 'rgba(239,68,68,0.4)' : feedback.type === 'info' ? 'rgba(56,189,248,0.4)' : 'rgba(34,197,94,0.4)'}`,
          color: feedback.type === 'error' ? '#fca5a5' : feedback.type === 'info' ? '#7dd3fc' : '#86efac',
        }}>
          {feedback.text}
        </div>
      )}

      {/* KPIs */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '1rem' }}>
        <div style={{ background: 'rgba(15,23,42,0.65)', border: '1px solid rgba(56,189,248,0.25)', borderRadius: '1.15rem', padding: '1.1rem 1.25rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: '#94a3b8', fontSize: '0.68rem', fontWeight: 900, textTransform: 'uppercase' }}>
            <Package size={14} color="#38bdf8" /> TOTAL CATÁLOGO
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', marginTop: '0.35rem' }}>
            <span style={{ fontSize: '1.8rem', fontWeight: 1000, color: 'white', lineHeight: 1 }}>{stats.total}</span>
            <span style={{ fontSize: '0.7rem', fontWeight: 800, color: '#38bdf8' }}>{stats.activeTotal} ACTIVOS</span>
          </div>
        </div>

        <div style={{ background: 'rgba(15,23,42,0.65)', border: '1px solid rgba(248,113,113,0.28)', borderRadius: '1.15rem', padding: '1.1rem 1.25rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: '#94a3b8', fontSize: '0.68rem', fontWeight: 900, textTransform: 'uppercase' }}>
            <Layers size={14} color="#f87171" /> TELAS ACTIVAS
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', marginTop: '0.35rem' }}>
            <span style={{ fontSize: '1.8rem', fontWeight: 1000, color: '#f87171', lineHeight: 1 }}>{stats.telasActive}</span>
            <span style={{ fontSize: '0.7rem', fontWeight: 800, color: '#64748b' }}>EN CAPTURA</span>
          </div>
        </div>

        <div style={{ background: 'rgba(15,23,42,0.65)', border: '1px solid rgba(74,222,128,0.28)', borderRadius: '1.15rem', padding: '1.1rem 1.25rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: '#94a3b8', fontSize: '0.68rem', fontWeight: 900, textTransform: 'uppercase' }}>
            <Tag size={14} color="#4ade80" /> AVÍOS ACTIVOS
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', marginTop: '0.35rem' }}>
            <span style={{ fontSize: '1.8rem', fontWeight: 1000, color: '#4ade80', lineHeight: 1 }}>{stats.aviosActive}</span>
            <span style={{ fontSize: '0.7rem', fontWeight: 800, color: '#64748b' }}>EN CAPTURA</span>
          </div>
        </div>

        <div style={{ background: 'rgba(15,23,42,0.65)', border: '1px solid rgba(251,191,36,0.25)', borderRadius: '1.15rem', padding: '1.1rem 1.25rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: '#94a3b8', fontSize: '0.68rem', fontWeight: 900, textTransform: 'uppercase' }}>
            <Ban size={14} color="#fbbf24" /> INACTIVOS / OCULTOS
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', marginTop: '0.35rem' }}>
            <span style={{ fontSize: '1.8rem', fontWeight: 1000, color: '#fbbf24', lineHeight: 1 }}>{stats.inactiveCount}</span>
            <span style={{ fontSize: '0.7rem', fontWeight: 800, color: '#64748b' }}>HISTORIAL INTACTO</span>
          </div>
        </div>
      </div>

      {/* Sub-pestañas de Tipo + Buscador */}
      <div style={{
        background: 'rgba(15,23,42,0.65)',
        border: '1px solid rgba(255,255,255,0.08)',
        borderRadius: '1.25rem',
        padding: '1rem 1.25rem',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '0.85rem',
      }}>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          {[
            { key: 'ALL', label: `TODOS (${items.length})`, color: '#38bdf8' },
            { key: 'TELA', label: `TELA (${items.filter(i => normalizeCategory(i.category) === 'TELA').length})`, color: '#f87171' },
            { key: 'AVIO', label: `AVÍOS (${items.filter(i => normalizeCategory(i.category) === 'AVIO').length})`, color: '#4ade80' },
            { key: 'INACTIVE', label: `INACTIVOS (${stats.inactiveCount})`, color: '#fbbf24' },
            ...(stats.uncategorizedCount > 0 ? [{ key: 'UNCAT', label: `SIN TIPO (${stats.uncategorizedCount})`, color: '#94a3b8' }] : []),
          ].map(tab => {
            const active = typeFilter === tab.key
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setTypeFilter(tab.key)}
                style={{
                  padding: '0.45rem 0.95rem',
                  borderRadius: '999px',
                  border: active ? `1px solid ${tab.color}66` : '1px solid rgba(255,255,255,0.08)',
                  background: active ? `${tab.color}20` : 'rgba(255,255,255,0.02)',
                  color: active ? tab.color : '#94a3b8',
                  fontWeight: 900,
                  fontSize: '0.74rem',
                  cursor: 'pointer',
                  textTransform: 'uppercase',
                }}
              >
                {tab.label}
              </button>
            )
          })}
        </div>

        <div style={{ position: 'relative', minWidth: '270px', flex: '1 1 280px', maxWidth: '420px' }}>
          <Search size={16} color="#64748b" style={{ position: 'absolute', left: '0.85rem', top: '50%', transform: 'translateY(-50%)' }} />
          <input
            type="text"
            placeholder="BUSCAR POR CÓDIGO ERP, DESCRIPCIÓN O MODELO..."
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            style={{ ...inputStyle, paddingLeft: '2.4rem', fontSize: '0.78rem' }}
          />
          {searchTerm && (
            <button
              type="button"
              onClick={() => setSearchTerm('')}
              style={{ position: 'absolute', right: '0.65rem', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer' }}
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Tabla de Productos */}
      <div style={{
        background: 'rgba(15,23,42,0.55)',
        border: '1px solid rgba(255,255,255,0.08)',
        borderRadius: '1.25rem',
        overflow: 'hidden',
      }}>
        <div style={{
          padding: '0.85rem 1.25rem',
          background: '#0b1120',
          borderBottom: '1px solid rgba(255,255,255,0.08)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.5rem',
        }}>
          <span style={{ fontSize: '0.75rem', fontWeight: 900, color: 'white', textTransform: 'uppercase' }}>
            LISTADO DE INSUMOS ({filteredItems.length} EN VISTA)
          </span>
          <span style={{ fontSize: '0.68rem', color: '#64748b', fontWeight: 800 }}>
            SINCRONIZACIÓN EN TIEMPO REAL CON MAQUILA - CAPTURA
          </span>
        </div>

        {loading ? (
          <div style={{ padding: '4rem', textAlign: 'center', color: '#64748b', fontWeight: 800, fontSize: '0.82rem' }}>
            CARGANDO CATÁLOGO DE INSUMOS...
          </div>
        ) : filteredItems.length === 0 ? (
          <div style={{ padding: '4rem 2rem', textAlign: 'center', color: '#64748b' }}>
            <p style={{ color: 'white', fontWeight: 900, textTransform: 'uppercase', marginBottom: '0.4rem' }}>
              NO SE ENCONTRARON INSUMOS
            </p>
            <p style={{ fontSize: '0.8rem', margin: 0 }}>
              Ajusta tu filtro/búsqueda o agrega un nuevo código con el botón <b>+ AGREGAR INSUMO</b>.
            </p>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.08)', background: 'rgba(2,6,23,0.45)' }}>
                  <th style={{ padding: '0.75rem 1rem', color: '#94a3b8', fontSize: '0.66rem', fontWeight: 900, textTransform: 'uppercase' }}>TIPO</th>
                  <th style={{ padding: '0.75rem 1rem', color: '#94a3b8', fontSize: '0.66rem', fontWeight: 900, textTransform: 'uppercase' }}>CÓDIGO ERP</th>
                  <th style={{ padding: '0.75rem 1rem', color: '#94a3b8', fontSize: '0.66rem', fontWeight: 900, textTransform: 'uppercase' }}>DESCRIPCIÓN / NOMBRE</th>
                  <th style={{ padding: '0.75rem 1rem', color: '#94a3b8', fontSize: '0.66rem', fontWeight: 900, textTransform: 'uppercase' }}>U. MEDIDA</th>
                  <th style={{ padding: '0.75rem 1rem', color: '#94a3b8', fontSize: '0.66rem', fontWeight: 900, textTransform: 'uppercase' }}>MODELO</th>
                  <th style={{ padding: '0.75rem 1rem', color: '#94a3b8', fontSize: '0.66rem', fontWeight: 900, textTransform: 'uppercase' }}>ESTATUS</th>
                  <th style={{ padding: '0.75rem 1rem', color: '#94a3b8', fontSize: '0.66rem', fontWeight: 900, textTransform: 'uppercase', textAlign: 'right' }}>ACCIONES</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map(item => {
                  const active = isItemActive(item)
                  const norm = normalizeCategory(item.category)
                  const isTela = norm === 'TELA'
                  const isAvio = norm === 'AVIO'

                  return (
                    <tr
                      key={item.id}
                      style={{
                        borderBottom: '1px solid rgba(255,255,255,0.05)',
                        opacity: active ? 1 : 0.58,
                        background: active ? 'transparent' : 'rgba(251,191,36,0.02)',
                      }}
                    >
                      <td style={{ padding: '0.8rem 1rem' }}>
                        <span style={{
                          display: 'inline-block',
                          padding: '0.22rem 0.6rem',
                          borderRadius: '0.45rem',
                          fontSize: '0.64rem',
                          fontWeight: 900,
                          textTransform: 'uppercase',
                          background: isTela ? 'rgba(248,113,113,0.15)' : isAvio ? 'rgba(74,222,128,0.15)' : 'rgba(148,163,184,0.15)',
                          color: isTela ? '#f87171' : isAvio ? '#4ade80' : '#94a3b8',
                          border: `1px solid ${isTela ? 'rgba(248,113,113,0.35)' : isAvio ? 'rgba(74,222,128,0.35)' : 'rgba(148,163,184,0.35)'}`,
                        }}>
                          {isTela ? 'TELA' : isAvio ? 'AVÍO' : (item.category || 'SIN TIPO')}
                        </span>
                      </td>
                      <td style={{ padding: '0.8rem 1rem', fontFamily: 'monospace', fontWeight: 900, color: '#38bdf8', fontSize: '0.84rem' }}>
                        {item.internal_code}
                      </td>
                      <td style={{ padding: '0.8rem 1rem', fontWeight: 800, color: 'white', fontSize: '0.84rem' }}>
                        {item.short_description}
                      </td>
                      <td style={{ padding: '0.8rem 1rem', color: '#cbd5e1', fontWeight: 800, fontSize: '0.78rem' }}>
                        {item.unit_of_measure || '—'}
                      </td>
                      <td style={{ padding: '0.8rem 1rem', color: '#94a3b8', fontWeight: 800, fontSize: '0.78rem' }}>
                        {item.model || 'SN'}
                      </td>
                      <td style={{ padding: '0.8rem 1rem' }}>
                        <button
                          type="button"
                          onClick={() => handleToggleStatus(item)}
                          title={active ? 'Clic para desactivar (ocultar en Captura)' : 'Clic para reactivar en Captura'}
                          style={{
                            padding: '0.26rem 0.65rem',
                            borderRadius: '999px',
                            border: `1px solid ${active ? 'rgba(34,197,94,0.4)' : 'rgba(251,191,36,0.4)'}`,
                            background: active ? 'rgba(34,197,94,0.14)' : 'rgba(251,191,36,0.12)',
                            color: active ? '#4ade80' : '#fbbf24',
                            fontWeight: 900,
                            fontSize: '0.64rem',
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.3rem',
                            textTransform: 'uppercase',
                          }}
                        >
                          {active ? <CheckCircle size={12} /> : <Ban size={12} />}
                          {active ? 'ACTIVO' : 'INACTIVO'}
                        </button>
                      </td>
                      <td style={{ padding: '0.8rem 1rem', textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', gap: '0.4rem' }}>
                          <button
                            type="button"
                            onClick={() => openEditModal(item)}
                            title="Editar insumo"
                            style={{
                              padding: '0.42rem 0.7rem',
                              borderRadius: '0.55rem',
                              border: '1px solid rgba(56,189,248,0.35)',
                              background: 'rgba(56,189,248,0.12)',
                              color: '#38bdf8',
                              fontWeight: 900,
                              fontSize: '0.68rem',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '0.3rem',
                            }}
                          >
                            <Pencil size={13} /> EDITAR
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteItem(item)}
                            title="Eliminar insumo"
                            style={{
                              padding: '0.42rem 0.55rem',
                              borderRadius: '0.55rem',
                              border: '1px solid rgba(239,68,68,0.35)',
                              background: 'rgba(239,68,68,0.12)',
                              color: '#f87171',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal Agregar / Editar Insumo */}
      {showFormModal && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.82)', backdropFilter: 'blur(8px)',
          zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem',
        }}>
          <div style={{
            background: '#0f172a',
            border: '1px solid rgba(56,189,248,0.35)',
            borderRadius: '1.5rem',
            padding: '1.75rem',
            maxWidth: '520px',
            width: '100%',
            boxShadow: '0 25px 60px rgba(0,0,0,0.65)',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
              <h3 style={{ fontSize: '1.15rem', fontWeight: 900, color: 'white', margin: 0, textTransform: 'uppercase' }}>
                {editingItem ? 'EDITAR INSUMO DE CATÁLOGO' : 'AGREGAR NUEVO INSUMO'}
              </h3>
              <button
                type="button"
                onClick={() => setShowFormModal(false)}
                style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            {formError && (
              <div style={{
                padding: '0.75rem 0.95rem',
                borderRadius: '0.75rem',
                marginBottom: '1rem',
                background: 'rgba(239,68,68,0.14)',
                border: '1px solid rgba(239,68,68,0.4)',
                color: '#fca5a5',
                fontSize: '0.78rem',
                fontWeight: 800,
              }}>
                ⚠️ {formError}
              </div>
            )}

            <form onSubmit={handleSaveItem} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {/* Tipo: TELA vs AVIO */}
              <div>
                <label style={{ display: 'block', fontSize: '0.68rem', fontWeight: 900, color: '#94a3b8', marginBottom: '0.4rem', textTransform: 'uppercase' }}>
                  TIPO DE INSUMO *
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.65rem' }}>
                  {[
                    { key: 'TELA', label: 'TELA', color: '#f87171', defaultUnit: 'KGS' },
                    { key: 'AVIO', label: 'AVÍO', color: '#4ade80', defaultUnit: 'Pzas' },
                  ].map(opt => {
                    const selected = formData.category === opt.key
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => setFormData(prev => ({
                          ...prev,
                          category: opt.key,
                          unit_of_measure: editingItem ? prev.unit_of_measure : opt.defaultUnit,
                        }))}
                        style={{
                          padding: '0.65rem',
                          borderRadius: '0.75rem',
                          border: selected ? `2px solid ${opt.color}` : '1px solid rgba(255,255,255,0.1)',
                          background: selected ? `${opt.color}20` : 'rgba(255,255,255,0.03)',
                          color: selected ? opt.color : '#64748b',
                          fontWeight: 900,
                          fontSize: '0.82rem',
                          cursor: 'pointer',
                        }}
                      >
                        {selected ? '✓ ' : ''}{opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Código ERP */}
              <div>
                <label style={{ display: 'block', fontSize: '0.68rem', fontWeight: 900, color: '#94a3b8', marginBottom: '0.35rem', textTransform: 'uppercase' }}>
                  CÓDIGO ERP / INTERNO *
                </label>
                <input
                  required
                  type="text"
                  placeholder="Ej: TLRAMFONE0 o AVBOT01"
                  value={formData.internal_code}
                  onChange={e => setFormData({ ...formData, internal_code: e.target.value })}
                  style={{ ...inputStyle, fontFamily: 'monospace', textTransform: 'uppercase' }}
                />
              </div>

              {/* Descripción / Nombre */}
              <div>
                <label style={{ display: 'block', fontSize: '0.68rem', fontWeight: 900, color: '#94a3b8', marginBottom: '0.35rem', textTransform: 'uppercase' }}>
                  DESCRIPCIÓN / NOMBRE DEL PRODUCTO (VISIBLE EN CAPTURA) *
                </label>
                <input
                  required
                  type="text"
                  placeholder="Ej: TELA AIRMAN RAMSEY NEGRO"
                  value={formData.short_description}
                  onChange={e => setFormData({ ...formData, short_description: e.target.value })}
                  style={inputStyle}
                />
              </div>

              {/* Unidad de medida + Modelo */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.68rem', fontWeight: 900, color: '#94a3b8', marginBottom: '0.35rem', textTransform: 'uppercase' }}>
                    UNIDAD DE MEDIDA *
                  </label>
                  <input
                    required
                    type="text"
                    placeholder="KGS, Pzas, Mts..."
                    value={formData.unit_of_measure}
                    onChange={e => setFormData({ ...formData, unit_of_measure: e.target.value })}
                    style={inputStyle}
                  />
                  <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap', marginTop: '0.4rem' }}>
                    {UNIT_PRESETS.map(u => (
                      <button
                        key={u}
                        type="button"
                        onClick={() => setFormData(prev => ({ ...prev, unit_of_measure: u }))}
                        style={{
                          padding: '0.16rem 0.45rem',
                          borderRadius: '0.35rem',
                          border: '1px solid rgba(255,255,255,0.1)',
                          background: formData.unit_of_measure === u ? 'rgba(56,189,248,0.2)' : 'rgba(255,255,255,0.03)',
                          color: formData.unit_of_measure === u ? '#38bdf8' : '#94a3b8',
                          fontSize: '0.62rem',
                          fontWeight: 800,
                          cursor: 'pointer',
                        }}
                      >
                        {u}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.68rem', fontWeight: 900, color: '#94a3b8', marginBottom: '0.35rem', textTransform: 'uppercase' }}>
                    MODELO (OPCIONAL)
                  </label>
                  <input
                    type="text"
                    placeholder="Ej: FORCE ONE o SN"
                    value={formData.model}
                    onChange={e => setFormData({ ...formData, model: e.target.value })}
                    style={inputStyle}
                  />
                </div>
              </div>

              {/* Estatus */}
              <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '0.75rem 0.95rem',
                borderRadius: '0.85rem',
                background: 'rgba(255,255,255,0.03)',
                border: '1px solid rgba(255,255,255,0.08)',
              }}>
                <div>
                  <span style={{ fontSize: '0.72rem', fontWeight: 900, color: 'white', display: 'block' }}>ESTATUS EN CAPTURA</span>
                  <span style={{ fontSize: '0.66rem', color: '#94a3b8', fontWeight: 600 }}>
                    {formData.is_active ? 'Visible en selectores de MAQUILA - CAPTURA' : 'Oculto en Captura (conserva historial)'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setFormData(prev => ({ ...prev, is_active: !prev.is_active }))}
                  style={{
                    padding: '0.35rem 0.85rem',
                    borderRadius: '999px',
                    border: `1px solid ${formData.is_active ? 'rgba(34,197,94,0.45)' : 'rgba(251,191,36,0.45)'}`,
                    background: formData.is_active ? 'rgba(34,197,94,0.18)' : 'rgba(251,191,36,0.16)',
                    color: formData.is_active ? '#4ade80' : '#fbbf24',
                    fontWeight: 900,
                    fontSize: '0.7rem',
                    cursor: 'pointer',
                  }}
                >
                  {formData.is_active ? '✓ ACTIVO' : 'INACTIVO'}
                </button>
              </div>

              <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', marginTop: '0.5rem' }}>
                <button
                  type="button"
                  onClick={() => setShowFormModal(false)}
                  style={{ ...btnBase, background: 'rgba(255,255,255,0.06)', color: '#94a3b8' }}
                >
                  CANCELAR
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  style={{ ...btnBase, background: 'linear-gradient(135deg, #0ea5e9, #2563eb)', opacity: saving ? 0.7 : 1 }}
                >
                  {saving ? 'GUARDANDO...' : editingItem ? 'GUARDAR CAMBIOS' : 'AGREGAR AL CATÁLOGO'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Importar Excel */}
      {showUploadModal && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.82)', backdropFilter: 'blur(8px)',
          zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem',
        }}>
          <div style={{
            background: '#0f172a', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '1.5rem',
            padding: '1.75rem', maxWidth: '480px', width: '100%', boxShadow: '0 25px 60px rgba(0,0,0,0.65)',
          }}>
            <h3 style={{ fontSize: '1.15rem', fontWeight: 900, color: 'white', marginBottom: '0.75rem', textTransform: 'uppercase' }}>
              IMPORTAR CATÁLOGO DESDE EXCEL
            </h3>
            <p style={{ color: '#94a3b8', fontSize: '0.82rem', lineHeight: 1.5, marginBottom: '1rem' }}>
              El archivo Excel (`.xlsx`, `.xls`, `.xlsm`) debe incluir encabezados con los nombres:
            </p>
            <ul style={{ color: '#cbd5e1', fontSize: '0.8rem', fontWeight: 700, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '0.45rem', marginBottom: '1.5rem' }}>
              <li style={{ background: 'rgba(255,255,255,0.03)', padding: '0.45rem 0.65rem', borderRadius: '0.5rem' }}>• CODIGO ERP</li>
              <li style={{ background: 'rgba(255,255,255,0.03)', padding: '0.45rem 0.65rem', borderRadius: '0.5rem' }}>• DESCRIPCION CORTA</li>
              <li style={{ background: 'rgba(255,255,255,0.03)', padding: '0.45rem 0.65rem', borderRadius: '0.5rem' }}>• CATEGORIA <span style={{ color: '#64748b' }}>(TELA o AVIO)</span></li>
              <li style={{ background: 'rgba(255,255,255,0.03)', padding: '0.45rem 0.65rem', borderRadius: '0.5rem' }}>• U MEDIDA <span style={{ color: '#64748b' }}>(KGS, Pzas, Mts...)</span></li>
              <li style={{ background: 'rgba(255,255,255,0.03)', padding: '0.45rem 0.65rem', borderRadius: '0.5rem' }}>• MODELO <span style={{ color: '#64748b' }}>(opcional, ej. FORCE ONE / SN)</span></li>
            </ul>
            <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => setShowUploadModal(false)}
                style={{ ...btnBase, background: 'rgba(255,255,255,0.06)', color: '#94a3b8' }}
              >
                CANCELAR
              </button>
              <input
                type="file"
                id="maquila-catalog-excel-input"
                accept=".xls,.xlsx,.xlsm"
                style={{ display: 'none' }}
                onChange={handleExcelUpload}
              />
              <label
                htmlFor="maquila-catalog-excel-input"
                style={{ ...btnBase, background: '#10b981', cursor: uploading ? 'wait' : 'pointer' }}
              >
                <Upload size={15} /> {uploading ? 'PROCESANDO...' : 'SELECCIONAR EXCEL'}
              </label>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
