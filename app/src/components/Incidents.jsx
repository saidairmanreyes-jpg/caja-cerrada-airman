import { useState, useEffect, useRef } from 'react'
import { supabase } from '../supabaseClient'
import { db } from '../firebase'
import { collection, addDoc, doc, setDoc, deleteDoc, query, where, onSnapshot, getDocs, runTransaction } from 'firebase/firestore'
import { useAuth } from '../context/AuthContext'
import { printLabel, connectPrinter } from '../utils/printer'
import { QRCodeSVG } from 'qrcode.react'
import * as XLSX from 'xlsx'
import {
  Search, Printer, Download, Lock, X, FileText, QrCode, LayoutDashboard,
  AlertTriangle, CheckCircle, Clock, ArrowUp, ArrowDown, ShieldAlert, Truck, RotateCcw, Trash2
} from 'lucide-react'
import {
  INC_WORK_AREAS,
  INC_AREA_MAP,
  INC_CAUSE_PRESETS,
  STRICT_INC_QR_REGEX,
  getIncAreaLabel,
  getIncAreaShortLabel,
} from '../config/incAreas'

const WAREHOUSES = ['MATRIZ', 'PLANTA', 'MEXICO', 'MONTERREY']

const formatDateDDMMYYYY = (dateInput) => {
  if (!dateInput) return '—'
  const d = new Date(dateInput)
  if (isNaN(d.getTime())) return '—'
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`
}

const formatTimeHHMMSS = (dateInput) => {
  if (!dateInput) return '—'
  const d = new Date(dateInput)
  if (isNaN(d.getTime())) return '—'
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

const formatDateTimeMX = (dateInput) => {
  if (!dateInput) return '—'
  const d = new Date(dateInput)
  if (isNaN(d.getTime())) return '—'
  return `${formatDateDDMMYYYY(d)} ${formatTimeHHMMSS(d)}`
}

const formatCurrencyMX = (val) => {
  const num = parseFloat(val) || 0
  return `$${num.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export default function Incidents() {
  const { user, profile, isAdmin, hasPermission, activeWarehouse, assignedAreas } = useAuth()

  // Permisos granulares del módulo INC
  const isMaster = profile?.role === 'master' || isAdmin
  const canCapture = isMaster || hasPermission('inc_capture')
  const canMonitor = isMaster || hasPermission('inc_monitor') || hasPermission('inc')
  const canSeeCosts = isMaster || hasPermission('inc_costs')
  const canSeeReports = isMaster || hasPermission('inc_reports')

  const [moduleTab, setModuleTab] = useState(canCapture ? 'capture' : 'monitor') // 'capture' | 'monitor'
  const [incidents, setIncidents] = useState([])
  const [loading, setLoading] = useState(true)

  // Impresora TSC
  const [printerConnected, setPrinterConnected] = useState(false)
  const [printerMsg, setPrinterMsg] = useState(null)

  // Refs para foco continuo del lector QR
  const captureScanInputRef = useRef(null)
  const monitorScanInputRef = useRef(null)

  // Formulario de captura de INC
  const [formData, setFormData] = useState({
    cliente: '',
    pedido_num: '',
    costo_pedido: '',
    almacen_origen: activeWarehouse || 'MATRIZ',
    causa: '',
    costo_inc: '',
    sm_folio: '',
    op_folio: '',
    recoleccion_notas: '',
    entrega_local_notas: '',
  })
  const [selectedRoute, setSelectedRoute] = useState(['SURTIMIENTO', 'AUDITORIA', 'EMPAQUE', 'ENVIO_CLIENTE'])
  const [formSubmitting, setFormSubmitting] = useState(false)
  const [formMessage, setFormMessage] = useState(null)

  const usesProductionOrder = selectedRoute.includes('ORDEN_PRODUCCION')
  const usesRecoleccion = selectedRoute.includes('RECOLECCION')
  const usesAsignarRuta = selectedRoute.includes('ASIGNAR_RUTA')

  // Próximo folio consecutivo estimado para vista previa en el formulario
  const nextPreviewNumber = incidents.reduce((maxNum, inc) => Math.max(maxNum, Number(inc.inc_number) || 0), incidents.length) + 1
  const nextPreviewFolio = `INC-${String(nextPreviewNumber).padStart(4, '0')}`

  // Lector QR
  const [scanCode, setScanCode] = useState('')
  const [scanFeedback, setScanFeedback] = useState(null)

  // Modal de captura de # DE GUÍA (Paso final ENVIO_CLIENTE)
  const [showGuideModal, setShowGuideModal] = useState(false)
  const [pendingGuideRecord, setPendingGuideRecord] = useState(null)
  const [guideNumber, setGuideNumber] = useState('')
  const [guideNotes, setGuideNotes] = useState('')
  const [guideSaving, setGuideSaving] = useState(false)
  const [cleaningTests, setCleaningTests] = useState(false)

  // Modal de vista previa / impresión de etiqueta INC
  const [selectedLabelRecord, setSelectedLabelRecord] = useState(null)

  // Filtros del monitor
  const [searchTerm, setSearchTerm] = useState('')
  const [filterStage, setFilterStage] = useState('ALL') // 'ALL' | 'EN_PROCESO' | 'COMPLETADA' | <AREA_KEY>
  const [filterWarehouse, setFilterWarehouse] = useState('ALL')

  // Audio feedback
  const playBeep = (type = 'success') => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext
      if (!AudioCtx) return
      const ctx = new AudioCtx()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      if (type === 'success') {
        osc.frequency.setValueAtTime(880, ctx.currentTime)
        gain.gain.setValueAtTime(0.15, ctx.currentTime)
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.15)
        osc.start()
        osc.stop(ctx.currentTime + 0.15)
      } else {
        osc.frequency.setValueAtTime(280, ctx.currentTime)
        gain.gain.setValueAtTime(0.22, ctx.currentTime)
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.32)
        osc.start()
        osc.stop(ctx.currentTime + 0.32)
      }
    } catch (e) {}
  }

  const refocusScanner = () => {
    setTimeout(() => {
      if (moduleTab === 'monitor' && monitorScanInputRef.current) {
        monitorScanInputRef.current.focus()
      } else if (moduleTab === 'capture' && captureScanInputRef.current) {
        captureScanInputRef.current.focus()
      }
    }, 50)
  }

  // Sincroniza almacén por defecto cuando cambia en el header
  useEffect(() => {
    if (activeWarehouse) {
      setFormData(prev => ({ ...prev, almacen_origen: prev.almacen_origen || activeWarehouse }))
    }
  }, [activeWarehouse])

  // Si el usuario no tiene permiso de captura, enviar al monitor
  useEffect(() => {
    if (!canCapture && canMonitor && moduleTab === 'capture') {
      setModuleTab('monitor')
    }
  }, [canCapture, canMonitor, moduleTab])

  // Suscripción en tiempo real a Firestore: inc_incidents
  useEffect(() => {
    setLoading(true)
    const unsub = onSnapshot(
      collection(db, 'inc_incidents'),
      (snap) => {
        const list = snap.docs.map(d => ({ firestoreId: d.id, ...d.data() }))
        list.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
        setIncidents(list)
        setLoading(false)
      },
      (err) => {
        console.error('Error escuchando inc_incidents:', err)
        setLoading(false)
      }
    )
    return () => unsub()
  }, [])

  // Normalizador estricto del código QR completo de INC
  const normalizeIncQR = (input) => {
    if (!input) return { raw: '', clean: '', isValidFullQR: false, normalizedId: '' }
    const raw = String(input).trim().replace(/[\r\n\t]/g, '')
    const clean = raw
      .replace(/['’`´_]/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .toUpperCase()

    const match = clean.match(STRICT_INC_QR_REGEX)
    if (!match) {
      return { raw, clean, isValidFullQR: false, normalizedId: '' }
    }
    const normalizedId = `INC-${match[1]}-${match[2]}-${match[3]}`
    return { raw, clean, isValidFullQR: true, normalizedId }
  }

  // Constructor dinámico de Ruta de Procesos
  const toggleRouteStep = (areaKey) => {
    setSelectedRoute(prev => {
      if (prev.includes(areaKey)) {
        return prev.filter(k => k !== areaKey)
      }
      return [...prev, areaKey]
    })
  }

  const moveRouteStep = (index, direction) => {
    setSelectedRoute(prev => {
      const target = index + direction
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const tmp = next[index]
      next[index] = next[target]
      next[target] = tmp
      return next
    })
  }

  // Conexión e impresión térmica TSC
  const handleConnectPrinter = async () => {
    setPrinterMsg(null)
    try {
      const port = await connectPrinter(true)
      if (port) {
        setPrinterConnected(true)
        setPrinterMsg({ type: 'success', text: '✅ Impresora TSC conectada correctamente vía Web Serial.' })
      } else {
        setPrinterMsg({ type: 'warning', text: '⚠️ No se seleccionó puerto o la impresora está ocupada. Puede imprimir VÍA NAVEGADOR.' })
      }
    } catch (err) {
      setPrinterMsg({ type: 'error', text: '❌ Error al conectar impresora TSC: ' + err.message })
    }
  }

  const triggerIncidentPrint = async (record) => {
    setPrinterMsg(null)
    try {
      const res = await printLabel({
        isIncident: true,
        code: record.id,
        incFolio: record.inc_folio || '',
        op: record.pedido_num,
        smFolio: record.sm_folio || '',
        opFolio: record.op_folio || '',
        almacenOrigen: record.almacen_origen,
        cliente: record.cliente,
        causa: record.causa,
        routeSteps: (record.ruta || []).map(k => getIncAreaShortLabel(k)),
        date: formatDateDDMMYYYY(record.created_at),
      })
      if (res.success) {
        setPrinterConnected(true)
        setPrinterMsg({ type: 'success', text: `🖨️ Etiqueta ${record.inc_folio || 'INC'} (${record.id}) enviada a impresora TSC 4"x2".` })
      } else {
        setPrinterMsg({ type: 'warning', text: '⚠️ Impresión directa no completada: ' + res.error + ' (use VÍA NAVEGADOR en la vista previa).' })
      }
      return res
    } catch (err) {
      setPrinterMsg({ type: 'warning', text: '⚠️ Error enviando a impresora TSC: ' + err.message })
      return { success: false, error: err.message }
    }
  }

  // Genera # DE INCIDENCIA consecutivo atómico en Firestore (counters/inc_incidents)
  const reserveNextIncidentNumber = async () => {
    const counterRef = doc(db, 'counters', 'inc_incidents')
    const fallbackBase = incidents.reduce((maxNum, inc) => Math.max(maxNum, Number(inc.inc_number) || 0), incidents.length)
    try {
      const nextNum = await runTransaction(db, async (tx) => {
        const snap = await tx.get(counterRef)
        const current = snap.exists() ? (Number(snap.data().last_number) || 0) : fallbackBase
        const next = Math.max(current, fallbackBase) + 1
        tx.set(counterRef, { last_number: next, updated_at: new Date().toISOString() }, { merge: true })
        return next
      })
      return nextNum
    } catch (err) {
      console.warn('Fallback consecutivo INC:', err.message)
      return fallbackBase + 1
    }
  }

  // Registro de nueva INC
  // Despacho automático a PROCESOS EXTERNOS -> RECOLECCIÓN + Alerta al Buzón de Logística
  // Se dispara SOLO cuando la INC entra efectivamente a la etapa RECOLECCION o ASIGNAR_RUTA
  // para no consumir anticipadamente el SLA hábil (2 días L-V) de Logística.
  const dispatchLogisticsForIncident = async (incData, mode, triggeredByName, nowIso) => {
    const isEntrega = mode === 'ASIGNAR_RUTA'
    const pedidoClean = String(incData.pedido_num || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || '0000'
    const fallbackNum = Number(String(incData.id || '').split('-').pop()) || Math.floor(100 + Math.random() * 900)
    const seqSuffix = String(incData.inc_number || fallbackNum).padStart(3, '0')
    const extId = isEntrega
      ? `EXT-REC-${pedidoClean}-ENT-${seqSuffix}`
      : `EXT-REC-${pedidoClean}-${seqSuffix}`

    const incFolio = incData.inc_folio || incData.id
    const refTag = incData.op_folio ? `OP #${incData.op_folio}` : `SM #${incData.sm_folio || ''}`
    const clienteUpper = String(incData.cliente || '').toUpperCase()
    const causaUpper = String(incData.causa || '').toUpperCase()
    const notesText = String(isEntrega ? (incData.entrega_local_notas || '') : (incData.recoleccion_notas || '')).trim()

    const observaciones = (
      isEntrega
        ? `${incFolio} (${refTag}) · ENTREGA LOCAL CLIENTE · CAUSA: ${causaUpper}${notesText ? ` · RUTA: ${notesText}` : ''}`
        : `${incFolio} (${refTag}) · CAUSA: ${causaUpper}${notesText ? ` · RECOLECCIÓN: ${notesText}` : ''}`
    ).toUpperCase().substring(0, 250)

    const extRecord = {
      id: extId,
      section: 'RECOLECCION',
      pedido_num: pedidoClean,
      cliente: clienteUpper,
      total_piezas: 0,
      proceso_nombre: isEntrega
        ? `ENTREGA LOCAL CLIENTE (${incFolio} · ${refTag})`
        : `RECOLECCIÓN CLIENTE (${incFolio} · ${refTag})`,
      proveedor_nombre: isEntrega
        ? `CLIENTE LOCAL: ${clienteUpper} / ${incFolio}`
        : `CLIENTE: ${clienteUpper} / ${incFolio}`,
      unit_cost: 0,
      total_cost: 0,
      procesos_detalle: JSON.stringify({
        tipo_ruta: isEntrega ? 'ENTREGA_LOCAL_INC' : 'RECOLECCION_INC',
        origen_seccion: 'INC',
        origen_record_id: incData.id,
        inc_folio: incFolio,
        proveedor: isEntrega ? `CLIENTE LOCAL: ${clienteUpper}` : `CLIENTE: ${clienteUpper}`,
        numero_cotizacion: isEntrega ? `${incFolio} (LOCAL)` : incFolio,
        metodo_pago: observaciones,
      }),
      observaciones,
      status: 'PENDIENTE',
      warehouse: incData.almacen_origen || activeWarehouse || 'MATRIZ',
      created_by_uid: user?.uid || '',
      created_by_name: triggeredByName,
      created_at: nowIso,
    }

    try {
      await supabase.from('external_processes').insert([extRecord])
    } catch (sbErr) {
      console.warn(`Supabase linked ${isEntrega ? 'entrega local' : 'recoleccion'} note:`, sbErr.message)
    }

    await setDoc(doc(db, 'external_processes', extRecord.id), extRecord)
    await addDoc(collection(db, 'external_processes_history'), {
      ...extRecord,
      action: isEntrega ? 'ENTREGA_LOCAL_DESDE_INC' : 'RECOLECCION_DESDE_INC',
    })

    await addDoc(collection(db, 'external_process_notifications'), {
      type: 'ALERTA_LOGISTICA',
      route_type: isEntrega ? 'ENTREGA' : 'RECOLECCION',
      origin_section: 'INC',
      origin_record_id: incData.id,
      inc_folio: incFolio,
      record_id: extRecord.id,
      pedido_num: extRecord.pedido_num,
      cliente: extRecord.cliente,
      proceso_nombre: extRecord.proceso_nombre,
      total_piezas: 0,
      proveedor_nombre: extRecord.proveedor_nombre,
      observaciones: extRecord.observaciones,
      section: 'RECOLECCION',
      created_at: nowIso,
      read: false,
      target_role: 'logistics',
      created_by_uid: user?.uid || '',
      created_by_name: triggeredByName,
      resolved_at: null,
    })

    return extRecord.id
  }

  const handleCreateIncident = async (e) => {
    e.preventDefault()
    setFormMessage(null)

    if (!canCapture) {
      setFormMessage({ type: 'error', text: '⛔ No tienes permisos asignados para capturar incidencias.' })
      return
    }

    const cliente = formData.cliente.trim()
    const pedidoClean = formData.pedido_num.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
    const smClean = formData.sm_folio.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
    const opClean = formData.op_folio.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
    const causa = formData.causa.trim()

    if (selectedRoute.length === 0) {
      setFormMessage({ type: 'error', text: '⚠️ Construya la RUTA DE PROCESOS agregando al menos un área antes de guardar.' })
      return
    }

    const docFolioClean = usesProductionOrder ? opClean : smClean
    if (!cliente || !pedidoClean || !docFolioClean || !formData.almacen_origen || !causa) {
      setFormMessage({
        type: 'error',
        text: usesProductionOrder
          ? '⚠️ Complete todos los campos obligatorios (*): Cliente, # de Pedido, # de Orden de Producción (OP), Almacén Origen y Causa de la INC.'
          : '⚠️ Complete todos los campos obligatorios (*): Cliente, # de Pedido, # de Salida SM, Almacén Origen y Causa de la INC.'
      })
      return
    }

    setFormSubmitting(true)
    const nowIso = new Date().toISOString()
    const createdByName = (profile?.name || user?.email || 'CALIDAD').toUpperCase()
    const costoPedido = parseFloat(formData.costo_pedido) || 0
    const costoInc = parseFloat(formData.costo_inc) || 0

    try {
      // 1. Asignar # DE INCIDENCIA consecutivo
      const nextNumber = await reserveNextIncidentNumber()
      const paddedSeq = String(nextNumber).padStart(4, '0')
      const incFolio = `INC-${paddedSeq}`
      const incId = `INC-${pedidoClean}-${docFolioClean}-${paddedSeq}`

      const baseInc = {
        id: incId,
        inc_number: nextNumber,
        inc_folio: incFolio,
        pedido_num: pedidoClean,
        reference_type: usesProductionOrder ? 'OP' : 'SM',
        sm_folio: usesProductionOrder ? '' : smClean,
        op_folio: usesProductionOrder ? opClean : '',
        cliente: cliente.toUpperCase(),
        almacen_origen: formData.almacen_origen,
        causa: causa.toUpperCase(),
        costo_pedido: costoPedido,
        costo_inc: costoInc,
        ruta: [...selectedRoute],
        current_step_index: 0,
        current_area: selectedRoute[0],
        status: 'EN_PROCESO',
        numero_guia: '',
        guia_notas: '',
        recoleccion_notas: formData.recoleccion_notas.trim().toUpperCase(),
        entrega_local_notas: formData.entrega_local_notas.trim().toUpperCase(),
        linked_recoleccion_id: '',
        linked_entrega_id: '',
        step_logs: [],
        created_by_uid: user?.uid || '',
        created_by_name: createdByName,
        created_at: nowIso,
        completed_at: null,
      }

      // 2. Despachar a Logística inmediatamente SOLO si el paso #1 de la ruta es RECOLECCIÓN o ASIGNAR_RUTA.
      // Si están más adelante en la ruta (ej. ASIGNAR_RUTA después de EMPAQUE), la alerta y el reloj SLA de Logística
      // se activarán automáticamente al liberarse la etapa previa.
      let linkedRecoleccionId = ''
      let linkedEntregaId = ''
      if (selectedRoute[0] === 'RECOLECCION') {
        linkedRecoleccionId = await dispatchLogisticsForIncident(baseInc, 'RECOLECCION', createdByName, nowIso)
      } else if (selectedRoute[0] === 'ASIGNAR_RUTA') {
        linkedEntregaId = await dispatchLogisticsForIncident(baseInc, 'ASIGNAR_RUTA', createdByName, nowIso)
      }

      // 3. Guardar la INC en inc_incidents e inc_history
      const newInc = {
        ...baseInc,
        linked_recoleccion_id: linkedRecoleccionId,
        linked_entrega_id: linkedEntregaId,
      }

      await setDoc(doc(db, 'inc_incidents', newInc.id), newInc)
      await addDoc(collection(db, 'inc_history'), {
        inc_id: newInc.id,
        inc_folio: newInc.inc_folio,
        pedido_num: newInc.pedido_num,
        sm_folio: newInc.sm_folio,
        op_folio: newInc.op_folio,
        linked_recoleccion_id: linkedRecoleccionId,
        linked_entrega_id: linkedEntregaId,
        action: 'CAPTURA_INC',
        area: 'CALIDAD',
        user_uid: newInc.created_by_uid,
        user_name: newInc.created_by_name,
        timestamp: nowIso,
      })

      const immediateSummary = [
        linkedRecoleccionId ? `Recolección (${linkedRecoleccionId})` : '',
        linkedEntregaId ? `Entrega Local (${linkedEntregaId})` : '',
      ].filter(Boolean).join(' y ')

      const scheduledSummary = [
        usesRecoleccion && !linkedRecoleccionId ? 'RECOLECCIÓN' : '',
        usesAsignarRuta && !linkedEntregaId ? 'ASIGNAR RUTA (ENTREGA LOCAL)' : '',
      ].filter(Boolean).join(' y ')

      let successText = `✅ Incidencia ${newInc.inc_folio} (${newInc.id}) registrada correctamente. Primera etapa en ruta: ${getIncAreaLabel(newInc.current_area)}.`
      if (immediateSummary) {
        successText = `✅ Incidencia ${newInc.inc_folio} (${newInc.id}) registrada. 🚚 Se creó ${immediateSummary} en PROCESOS EXTERNOS → RECOLECCIÓN (lista para imprimir etiqueta) y se envió alerta al Buzón de Logística.`
      }
      if (scheduledSummary) {
        successText += ` 🕒 La alerta a Logística de ${scheduledSummary} se enviará automáticamente al llegar a esa etapa (sin consumir antes el SLA).`
      }

      setFormMessage({ type: 'success', text: successText })

      // Abrir vista previa de etiqueta e intentar impresión TSC
      setSelectedLabelRecord(newInc)
      if (printerConnected) {
        await triggerIncidentPrint(newInc)
      }

      // Resetear formulario conservando almacén
      setFormData({
        cliente: '',
        pedido_num: '',
        costo_pedido: '',
        almacen_origen: activeWarehouse || 'MATRIZ',
        causa: '',
        costo_inc: '',
        sm_folio: '',
        op_folio: '',
        recoleccion_notas: '',
        entrega_local_notas: '',
      })
      setSelectedRoute(['SURTIMIENTO', 'AUDITORIA', 'EMPAQUE', 'ENVIO_CLIENTE'])
    } catch (err) {
      console.error('Error guardando INC:', err)
      setFormMessage({ type: 'error', text: '❌ Error al guardar la incidencia: ' + err.message })
    } finally {
      setFormSubmitting(false)
    }
  }

  // Avance real de etapa en Firestore (usado por pasos normales y tras capturar # de Guía)
  const commitStepRelease = async (record, extraFields = {}) => {
    const nowIso = new Date().toISOString()
    const currentUserName = (profile?.name || user?.email || 'USUARIO').toUpperCase()
    const currentIdx = Number(record.current_step_index || 0)
    const route = Array.isArray(record.ruta) ? record.ruta : []
    const completedArea = route[currentIdx]
    const nextIdx = currentIdx + 1
    const isFinished = nextIdx >= route.length

    const newLog = {
      area: completedArea,
      user_uid: user?.uid || '',
      user_name: currentUserName,
      scanned_at: nowIso,
      ...(extraFields.numero_guia ? { numero_guia: extraFields.numero_guia } : {}),
    }

    const updatedLogs = [...(Array.isArray(record.step_logs) ? record.step_logs : []), newLog]

    const nextArea = isFinished ? null : route[nextIdx]

    // Si la INC avanza a ASIGNAR_RUTA o RECOLECCION y aún no se ha creado su orden logística,
    // despacharla en este momento exacto para activar la alerta en Buzón de Logística e iniciar su SLA.
    let dispatchedLogistics = null
    if (nextArea === 'ASIGNAR_RUTA' && !record.linked_entrega_id) {
      const entregaId = await dispatchLogisticsForIncident(record, 'ASIGNAR_RUTA', currentUserName, nowIso)
      dispatchedLogistics = { mode: 'ASIGNAR_RUTA', id: entregaId }
    } else if (nextArea === 'RECOLECCION' && !record.linked_recoleccion_id) {
      const recId = await dispatchLogisticsForIncident(record, 'RECOLECCION', currentUserName, nowIso)
      dispatchedLogistics = { mode: 'RECOLECCION', id: recId }
    }

    const updates = {
      step_logs: updatedLogs,
      current_step_index: nextIdx,
      current_area: nextArea,
      status: isFinished ? 'COMPLETADA' : 'EN_PROCESO',
      ...(isFinished ? { completed_at: nowIso } : {}),
      ...(dispatchedLogistics?.mode === 'ASIGNAR_RUTA' ? { linked_entrega_id: dispatchedLogistics.id } : {}),
      ...(dispatchedLogistics?.mode === 'RECOLECCION' ? { linked_recoleccion_id: dispatchedLogistics.id } : {}),
      ...extraFields,
    }

    await setDoc(doc(db, 'inc_incidents', record.id), updates, { merge: true })
    await addDoc(collection(db, 'inc_history'), {
      inc_id: record.id,
      inc_folio: record.inc_folio || '',
      pedido_num: record.pedido_num,
      sm_folio: record.sm_folio || '',
      op_folio: record.op_folio || '',
      action: isFinished ? 'CIERRE_INC' : 'LIBERACION_AREA',
      area: completedArea,
      next_area: updates.current_area,
      ...(dispatchedLogistics?.mode === 'ASIGNAR_RUTA' ? { linked_entrega_id: dispatchedLogistics.id } : {}),
      ...(dispatchedLogistics?.mode === 'RECOLECCION' ? { linked_recoleccion_id: dispatchedLogistics.id } : {}),
      numero_guia: extraFields.numero_guia || record.numero_guia || '',
      user_uid: user?.uid || '',
      user_name: currentUserName,
      timestamp: nowIso,
    })

    return { updates, completedArea, isFinished, dispatchedLogistics }
  }

  // Escaneo QR Estricto + Candado Obligatorio por Usuario y Área Asignada
  const handleQRScan = async (e) => {
    if (e) e.preventDefault()
    const inputVal = scanCode
    if (!inputVal || !inputVal.trim()) {
      refocusScanner()
      return
    }

    const { raw, isValidFullQR, normalizedId } = normalizeIncQR(inputVal)
    setScanCode('')
    setScanFeedback(null)

    // 1. Validación estricta: Prohibido procesar solo con # Pedido o # SM
    if (!isValidFullQR) {
      playBeep('error')
      setScanFeedback({
        type: 'error',
        text: `⛔ CÓDIGO QR INCOMPLETO O INVÁLIDO ("${raw}"): Debe escanear o ingresar el código QR completo de la etiqueta (ej. INC-30474-SM8821-419). No se permite avanzar solo con el # de pedido o # de SM.`
      })
      refocusScanner()
      return
    }

    try {
      // 2. Búsqueda EXCLUSIVA por ID exacto
      let target = incidents.find(r => r && String(r.id || '').toUpperCase() === normalizedId)
      if (!target) {
        const q = query(collection(db, 'inc_incidents'), where('id', '==', normalizedId))
        const snap = await getDocs(q)
        if (!snap.empty) {
          target = { firestoreId: snap.docs[0].id, ...snap.docs[0].data() }
        }
      }

      if (!target) {
        playBeep('error')
        setScanFeedback({
          type: 'error',
          text: `❌ No se encontró ninguna incidencia registrada con el código QR exacto: "${normalizedId}".`
        })
        return
      }

      if (target.status === 'COMPLETADA') {
        playBeep('error')
        setScanFeedback({
          type: 'info',
          text: `ℹ️ La incidencia ${target.id} (Pedido #${target.pedido_num}) ya fue COMPLETADA el ${formatDateTimeMX(target.completed_at)}${target.numero_guia ? ` · Guía: ${target.numero_guia}` : ''}.`
        })
        return
      }

      const route = Array.isArray(target.ruta) ? target.ruta : []
      const currentIdx = Number(target.current_step_index || 0)
      const expectedArea = route[currentIdx]

      if (!expectedArea) {
        playBeep('error')
        setScanFeedback({ type: 'error', text: `⚠️ La incidencia ${target.id} no tiene una etapa activa válida en su ruta.` })
        return
      }

      // 3. CANDADO CRÍTICO POR USUARIO Y ÁREA ASIGNADA (ADMIN - ALMACENISTAS)
      const userHasArea = Array.isArray(assignedAreas) && assignedAreas.includes(expectedArea)
      if (!userHasArea) {
        const areaLabel = getIncAreaLabel(expectedArea)
        playBeep('error')
        setScanFeedback({
          type: 'error',
          text: `⛔ Acceso denegado: Esta INC (${target.id}) se encuentra en etapa de ${areaLabel}. Solo un responsable asignado al área de ${areaLabel} puede liberar este proceso.${isMaster ? ' (Puedes asignarte esta área en ADMIN → ALMACENISTAS).' : ''}`
        })
        return
      }

      // 4. Si es el paso ENVIO_CLIENTE, solicitar obligatoriamente # DE GUÍA
      if (expectedArea === 'ENVIO_CLIENTE') {
        setPendingGuideRecord(target)
        setGuideNumber('')
        setGuideNotes('')
        setShowGuideModal(true)
        playBeep('success')
        setScanFeedback({
          type: 'info',
          text: `📦 Etapa final ENVÍO / CLIENTE validada para ${target.id}. Ingrese el # DE GUÍA para completar la entrega.`
        })
        return
      }

      // 5. Liberar etapa normal y avanzar al siguiente paso de la ruta
      const { updates, completedArea, isFinished, dispatchedLogistics } = await commitStepRelease(target)
      playBeep('success')
      const logisticsNotice = dispatchedLogistics
        ? ` 🚚 Alerta enviada al Buzón de Logística y alta en PROCESOS EXTERNOS → RECOLECCIÓN (${dispatchedLogistics.id}) lista para imprimir etiqueta.`
        : ''
      setScanFeedback({
        type: 'success',
        text: isFinished
          ? `✅ [${getIncAreaLabel(completedArea)} LIBERADO] Incidencia ${target.id} (#${target.pedido_num}) COMPLETADA al 100%.`
          : `✅ [${getIncAreaLabel(completedArea)} LIBERADO] ${target.id} (#${target.pedido_num}) avanzó a la siguiente etapa: ${getIncAreaLabel(updates.current_area)}.${logisticsNotice}`
      })
    } catch (err) {
      console.error('Error escaneando INC:', err)
      playBeep('error')
      setScanFeedback({ type: 'error', text: '❌ Error al procesar el escaneo: ' + err.message })
    } finally {
      if (!showGuideModal) refocusScanner()
    }
  }

  // Confirmación del # de Guía en paso ENVIO_CLIENTE
  const handleConfirmGuide = async (e) => {
    if (e) e.preventDefault()
    if (!pendingGuideRecord) return
    if (!guideNumber.trim()) {
      alert('⚠️ El # DE GUÍA de envío es obligatorio para completar la entrega al cliente.')
      return
    }

    setGuideSaving(true)
    try {
      const cleanGuide = guideNumber.trim().toUpperCase()
      await commitStepRelease(pendingGuideRecord, {
        numero_guia: cleanGuide,
        guia_notas: guideNotes.trim().toUpperCase(),
      })

      playBeep('success')
      setScanFeedback({
        type: 'success',
        text: `🎉 [ENTREGADA / COMPLETADA] Incidencia ${pendingGuideRecord.id} (#${pendingGuideRecord.pedido_num}) cerrada con # DE GUÍA: ${cleanGuide}.`
      })
      setShowGuideModal(false)
      setPendingGuideRecord(null)
      setGuideNumber('')
      setGuideNotes('')
      refocusScanner()
    } catch (err) {
      alert('❌ Error al guardar # de Guía: ' + err.message)
    } finally {
      setGuideSaving(false)
    }
  }

  // Eliminar una sola INC (Solo Master) junto con sus órdenes/alertas logísticas vinculadas
  const handleDeleteSingleIncident = async (inc) => {
    if (!isMaster) return
    const label = inc.inc_folio ? `${inc.inc_folio} (${inc.id})` : inc.id
    if (!window.confirm(`¿Eliminar definitivamente la incidencia ${label} y sus alertas logísticas vinculadas?`)) return

    try {
      await deleteDoc(doc(db, 'inc_incidents', inc.firestoreId || inc.id))

      const linkedExtIds = [inc.linked_recoleccion_id, inc.linked_entrega_id].filter(Boolean)
      for (const extId of linkedExtIds) {
        try { await deleteDoc(doc(db, 'external_processes', extId)) } catch {}
      }

      const histSnap = await getDocs(query(collection(db, 'inc_history'), where('inc_id', '==', inc.id)))
      for (const d of histSnap.docs) {
        try { await deleteDoc(d.ref) } catch {}
      }

      const notifSnap = await getDocs(query(collection(db, 'external_process_notifications'), where('origin_record_id', '==', inc.id)))
      for (const d of notifSnap.docs) {
        try { await deleteDoc(d.ref) } catch {}
      }

      setScanFeedback({ type: 'info', text: `🗑️ Incidencia ${label} eliminada correctamente.` })
    } catch (err) {
      alert('❌ Error al eliminar incidencia: ' + err.message)
    }
  }

  // Limpiar todas las capturas de prueba de INC y reiniciar consecutivo a INC-0001 (Solo Master)
  const handleCleanupAllIncTests = async () => {
    if (!isMaster) return
    const confirmation = window.prompt(
      '⚠️ LIMPIEZA COMPLETA DEL MÓDULO INC (PRUEBAS)\n\nEsto eliminará:\n• Todas las incidencias en INC\n• Su historial de escaneos\n• ÚNICAMENTE las órdenes y alertas de Logística generadas desde INC (sin tocar órdenes reales de Recolección/Maquila)\n• Reiniciará el consecutivo para comenzar limpio en INC-0001\n\nEscribe LIMPIAR para confirmar:'
    )
    if (!confirmation || confirmation.trim().toUpperCase() !== 'LIMPIAR') return

    setCleaningTests(true)
    try {
      let deletedInc = 0
      let deletedHist = 0
      let deletedExt = 0
      let deletedNotif = 0

      // 1. Eliminar inc_incidents
      const incSnap = await getDocs(collection(db, 'inc_incidents'))
      for (const d of incSnap.docs) {
        await deleteDoc(d.ref)
        deletedInc++
      }

      // 2. Eliminar inc_history
      const incHistSnap = await getDocs(collection(db, 'inc_history'))
      for (const d of incHistSnap.docs) {
        await deleteDoc(d.ref)
        deletedHist++
      }

      // 3. Eliminar ÚNICAMENTE órdenes en external_processes originadas desde INC
      const extSnap = await getDocs(collection(db, 'external_processes'))
      for (const d of extSnap.docs) {
        const data = d.data() || {}
        const det = String(data.procesos_detalle || '')
        if (det.includes('"origen_seccion":"INC"') || det.includes('RECOLECCION_INC') || det.includes('ENTREGA_LOCAL_INC')) {
          await deleteDoc(d.ref)
          deletedExt++
        }
      }

      // 4. Eliminar historial en external_processes_history originado desde INC
      const extHistSnap = await getDocs(collection(db, 'external_processes_history'))
      for (const d of extHistSnap.docs) {
        const data = d.data() || {}
        if (data.action === 'RECOLECCION_DESDE_INC' || data.action === 'ENTREGA_LOCAL_DESDE_INC') {
          await deleteDoc(d.ref)
        }
      }

      // 5. Eliminar alertas del Buzón originadas desde INC
      const notifSnap = await getDocs(collection(db, 'external_process_notifications'))
      for (const d of notifSnap.docs) {
        const data = d.data() || {}
        if (data.origin_section === 'INC' || data.inc_folio) {
          await deleteDoc(d.ref)
          deletedNotif++
        }
      }

      // 6. Reiniciar contador consecutivo a 0 (próxima captura = INC-0001)
      await setDoc(doc(db, 'counters', 'inc_incidents'), {
        seq: 0,
        updated_at: new Date().toISOString(),
        reset_by: (profile?.name || user?.email || 'MASTER').toUpperCase(),
      })

      setScanFeedback({
        type: 'success',
        text: `🧹 Limpieza completada: ${deletedInc} INC, ${deletedHist} logs, ${deletedExt} órdenes logísticas de INC y ${deletedNotif} alertas de Buzón eliminadas. Próximo folio reiniciado a INC-0001.`
      })
    } catch (err) {
      alert('❌ Error durante la limpieza: ' + err.message)
    } finally {
      setCleaningTests(false)
    }
  }

  // Filtrado del monitor
  const filteredIncidents = incidents.filter(inc => {
    const q = searchTerm.trim().toLowerCase()
    const matchesSearch = !q ||
      String(inc.id || '').toLowerCase().includes(q) ||
      String(inc.inc_folio || '').toLowerCase().includes(q) ||
      String(inc.pedido_num || '').toLowerCase().includes(q) ||
      String(inc.sm_folio || '').toLowerCase().includes(q) ||
      String(inc.op_folio || '').toLowerCase().includes(q) ||
      String(inc.linked_recoleccion_id || '').toLowerCase().includes(q) ||
      String(inc.linked_entrega_id || '').toLowerCase().includes(q) ||
      String(inc.cliente || '').toLowerCase().includes(q) ||
      String(inc.causa || '').toLowerCase().includes(q) ||
      String(inc.numero_guia || '').toLowerCase().includes(q)

    const matchesWarehouse = filterWarehouse === 'ALL' || inc.almacen_origen === filterWarehouse

    let matchesStage = true
    if (filterStage === 'EN_PROCESO') matchesStage = inc.status === 'EN_PROCESO'
    else if (filterStage === 'COMPLETADA') matchesStage = inc.status === 'COMPLETADA'
    else if (filterStage !== 'ALL') matchesStage = inc.status === 'EN_PROCESO' && inc.current_area === filterStage

    return matchesSearch && matchesWarehouse && matchesStage
  })

  // KPIs superiores
  const activeIncidentsCount = filteredIncidents.filter(i => i.status === 'EN_PROCESO').length
  const completedIncidentsCount = filteredIncidents.filter(i => i.status === 'COMPLETADA').length
  const totalIncCost = filteredIncidents.reduce((sum, i) => sum + (parseFloat(i.costo_inc) || 0), 0)
  const totalOrdersCost = filteredIncidents.reduce((sum, i) => sum + (parseFloat(i.costo_pedido) || 0), 0)

  // Exportación Completa a Excel (.xlsx con 2 hojas) y CSV
  const exportIncidentsReport = (format = 'excel', exportAll = false) => {
    if (!canSeeReports) {
      alert('⛔ No tienes permisos asignados para exportar reportes de incidencias.')
      return
    }

    const sourceList = exportAll ? incidents : filteredIncidents
    if (sourceList.length === 0) {
      alert('No hay incidencias disponibles para exportar con los filtros actuales.')
      return
    }

    // Hoja 1: Detalle completo por INC incluyendo # de Incidencia, SM/OP, Logística y todas las áreas
    const mainRows = sourceList.map(inc => {
      const route = Array.isArray(inc.ruta) ? inc.ruta : []
      const logs = Array.isArray(inc.step_logs) ? inc.step_logs : []
      const hasOp = Boolean(inc.op_folio)

      const row = {
        '# DE INCIDENCIA': inc.inc_folio || '—',
        'CÓDIGO QR': inc.id || '',
        'FECHA CAPTURA': formatDateDDMMYYYY(inc.created_at),
        'HORA CAPTURA': formatTimeHHMMSS(inc.created_at),
        'USUARIO CAPTURA': inc.created_by_name || '—',
        '# DE PEDIDO': inc.pedido_num || '',
        'TIPO REFERENCIA': hasOp ? 'ORDEN DE PRODUCCIÓN' : 'SALIDA SM (ERP)',
        '# DE SALIDA SM (ERP)': inc.sm_folio || '—',
        '# DE ORDEN DE PRODUCCIÓN (OP)': inc.op_folio || '—',
        'FOLIO RECOLECCIÓN LOGÍSTICA': inc.linked_recoleccion_id || '—',
        'FOLIO ENTREGA LOCAL LOGÍSTICA': inc.linked_entrega_id || '—',
        'NOMBRE DEL CLIENTE': inc.cliente || '',
        'ALMACÉN ORIGEN': inc.almacen_origen || '',
        'CAUSA DE LA INC': inc.causa || '',
      }

      if (canSeeCosts) {
        row['COSTO DEL PEDIDO ($)'] = parseFloat(inc.costo_pedido) || 0
        row['COSTO DE LA INC ($)'] = parseFloat(inc.costo_inc) || 0
      }

      row['RUTA DE PROCESOS ASIGNADA'] = route.map(k => getIncAreaLabel(k)).join(' -> ')
      row['ESTATUS'] = inc.status === 'COMPLETADA' ? 'COMPLETADA' : 'EN PROCESO'
      row['ETAPA / ÁREA ACTUAL'] = inc.status === 'COMPLETADA' ? 'COMPLETADA' : getIncAreaLabel(inc.current_area)
      row['# DE GUÍA'] = inc.numero_guia || '—'
      row['FECHA Y HORA CIERRE'] = inc.completed_at ? formatDateTimeMX(inc.completed_at) : 'PENDIENTE'

      // Columnas de trazabilidad para cada una de las 7 áreas
      INC_WORK_AREAS.forEach(area => {
        const inRoute = route.includes(area.key)
        const logEntry = logs.find(l => l.area === area.key)
        const userCol = `${area.label} — USUARIO`
        const timeCol = `${area.label} — FECHA Y HORA`
        if (!inRoute) {
          row[userCol] = 'N/A'
          row[timeCol] = 'N/A'
        } else if (logEntry) {
          row[userCol] = logEntry.user_name || '—'
          row[timeCol] = formatDateTimeMX(logEntry.scanned_at)
        } else {
          row[userCol] = 'PENDIENTE'
          row[timeCol] = 'PENDIENTE'
        }
      })

      return row
    })

    const dateTag = new Date().toISOString().slice(0, 10)
    const scopeTag = exportAll ? 'Completo' : 'Filtrado'

    if (format === 'excel') {
      const wb = XLSX.utils.book_new()
      const wsMain = XLSX.utils.json_to_sheet(mainRows)
      wsMain['!cols'] = Object.keys(mainRows[0]).map(k => ({ wch: Math.max(k.length + 3, 20) }))
      XLSX.utils.book_append_sheet(wb, wsMain, 'Incidencias_INC')

      // Hoja 2: Bitácora cronológica de escaneos por área
      const logRows = []
      sourceList.forEach(inc => {
        const logs = Array.isArray(inc.step_logs) ? inc.step_logs : []
        logs.forEach((log, idx) => {
          logRows.push({
            '# DE INCIDENCIA': inc.inc_folio || '—',
            'CÓDIGO QR': inc.id || '',
            '# DE PEDIDO': inc.pedido_num || '',
            '# SM / OP': inc.op_folio ? `OP: ${inc.op_folio}` : (inc.sm_folio || '—'),
            'CLIENTE': inc.cliente || '',
            'PASO #': idx + 1,
            'ÁREA / PROCESO': getIncAreaLabel(log.area),
            'USUARIO RESPONSABLE': log.user_name || '—',
            'FECHA ESCANEO': formatDateDDMMYYYY(log.scanned_at),
            'HORA ESCANEO': formatTimeHHMMSS(log.scanned_at),
            '# DE GUÍA': log.numero_guia || (log.area === 'ENVIO_CLIENTE' ? (inc.numero_guia || '—') : '—'),
          })
        })
      })

      const wsLogs = XLSX.utils.json_to_sheet(
        logRows.length > 0
          ? logRows
          : [{ 'MENSAJE': 'Aún no hay escaneos registrados en el rango seleccionado.' }]
      )
      wsLogs['!cols'] = Object.keys(logRows[0] || { MENSAJE: '' }).map(k => ({ wch: Math.max(k.length + 3, 18) }))
      XLSX.utils.book_append_sheet(wb, wsLogs, 'Bitacora_por_Area')

      XLSX.writeFile(wb, `Reporte_INC_Incidencias_${scopeTag}_${dateTag}.xlsx`)
    } else {
      const ws = XLSX.utils.json_to_sheet(mainRows)
      const csvOutput = XLSX.utils.sheet_to_csv(ws)
      const blob = new Blob(['\uFEFF' + csvOutput], { type: 'text/csv;charset=utf-8;' })
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.setAttribute('download', `Reporte_INC_Incidencias_${scopeTag}_${dateTag}.csv`)
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
    }
  }

  if (!canCapture && !canMonitor) {
    return (
      <div style={{ padding: '3rem', textAlign: 'center', background: 'rgba(15,23,42,0.8)', borderRadius: '1.5rem', border: '1px solid rgba(239,68,68,0.2)', color: 'white' }}>
        <Lock size={48} color="#ef4444" style={{ marginBottom: '1rem' }} />
        <h2 style={{ fontSize: '1.5rem', fontWeight: 1000, color: '#ef4444', textTransform: 'uppercase' }}>ACCESO RESTRINGIDO</h2>
        <p style={{ color: '#94a3b8', fontSize: '0.9rem', marginTop: '0.5rem', maxWidth: '500px', margin: '0.5rem auto' }}>
          No tienes permisos asignados para acceder al módulo INC (Incidencias). Contacta a un Usuario Master.
        </p>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem', minHeight: '100%' }}>

      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#f43f5e', marginBottom: '0.25rem' }}>
            <span style={{ fontSize: '0.75rem', fontWeight: 1000, textTransform: 'uppercase', letterSpacing: '0.25em' }}>
              CALIDAD Y REPOSICIONES POR INCIDENCIA
            </span>
          </div>
          <h1 style={{ fontSize: '2.25rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', letterSpacing: '-0.02em', margin: 0 }}>
            MÓDULO <span style={{ color: '#f43f5e' }}>INC (INCIDENCIAS)</span>
          </h1>
          {/* Áreas asignadas al usuario actual */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.6rem' }}>
            <span style={{ fontSize: '0.65rem', fontWeight: 900, color: '#64748b', textTransform: 'uppercase' }}>
              TUS ÁREAS AUTORIZADAS PARA ESCANEO:
            </span>
            {assignedAreas.length === 0 ? (
              <span style={{ fontSize: '0.65rem', fontWeight: 900, color: '#fbbf24', background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.35)', padding: '0.15rem 0.55rem', borderRadius: '0.4rem' }}>
                ⚠️ SIN ÁREAS ASIGNADAS (CONFIGURAR EN ADMIN → ALMACENISTAS)
              </span>
            ) : (
              assignedAreas.map(areaKey => {
                const a = INC_AREA_MAP[areaKey]
                return (
                  <span
                    key={areaKey}
                    style={{
                      fontSize: '0.62rem', fontWeight: 900, padding: '0.15rem 0.55rem', borderRadius: '0.4rem',
                      background: a?.bg || 'rgba(59,130,246,0.15)', color: a?.color || '#60a5fa',
                      border: `1px solid ${a?.border || 'rgba(59,130,246,0.35)'}`, textTransform: 'uppercase'
                    }}
                  >
                    ✓ {a?.label || areaKey}
                  </span>
                )
              })
            )}
          </div>
        </div>

        <button
          onClick={handleConnectPrinter}
          style={{
            padding: '0.75rem 1.25rem',
            borderRadius: '1rem',
            background: printerConnected ? 'rgba(34,197,94,0.15)' : 'rgba(255,255,255,0.05)',
            border: `1px solid ${printerConnected ? 'rgba(34,197,94,0.3)' : 'rgba(255,255,255,0.1)'}`,
            color: printerConnected ? '#4ade80' : '#94a3b8',
            fontWeight: 1000,
            fontSize: '0.75rem',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: '0.5rem',
            textTransform: 'uppercase'
          }}
        >
          <Printer size={16} /> {printerConnected ? 'IMPRESORA TSC LISTA (4"x2")' : 'CONECTAR IMPRESORA TSC'}
        </button>
      </div>

      {printerMsg && (
        <div style={{
          padding: '0.75rem 1.25rem', borderRadius: '1rem', fontSize: '0.8rem', fontWeight: 900,
          background: printerMsg.type === 'error' ? 'rgba(239,68,68,0.15)' : printerMsg.type === 'warning' ? 'rgba(245,158,11,0.15)' : 'rgba(34,197,94,0.15)',
          border: `1px solid ${printerMsg.type === 'error' ? '#ef4444' : printerMsg.type === 'warning' ? '#f59e0b' : '#22c55e'}`,
          color: printerMsg.type === 'error' ? '#f87171' : printerMsg.type === 'warning' ? '#fbbf24' : '#4ade80'
        }}>
          {printerMsg.text}
        </div>
      )}

      {/* Navigation Tabs */}
      <div style={{ display: 'flex', borderBottom: '1px solid rgba(255,255,255,0.08)', gap: '1rem', flexWrap: 'wrap' }}>
        {canCapture && (
          <button
            onClick={() => setModuleTab('capture')}
            style={{
              padding: '0.875rem 1.75rem',
              border: 'none',
              borderBottom: moduleTab === 'capture' ? '3px solid #f43f5e' : '3px solid transparent',
              background: 'transparent',
              color: moduleTab === 'capture' ? 'white' : '#64748b',
              fontWeight: 1000,
              fontSize: '0.85rem',
              textTransform: 'uppercase',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '0.5rem',
            }}
          >
            <FileText size={18} color={moduleTab === 'capture' ? '#f43f5e' : '#64748b'} />
            1. CAPTURA Y REGISTRO
          </button>
        )}

        {canMonitor && (
          <button
            onClick={() => setModuleTab('monitor')}
            style={{
              padding: '0.875rem 1.75rem',
              border: 'none',
              borderBottom: moduleTab === 'monitor' ? '3px solid #f43f5e' : '3px solid transparent',
              background: 'transparent',
              color: moduleTab === 'monitor' ? 'white' : '#64748b',
              fontWeight: 1000,
              fontSize: '0.85rem',
              textTransform: 'uppercase',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '0.5rem',
            }}
          >
            <LayoutDashboard size={18} color={moduleTab === 'monitor' ? '#f43f5e' : '#64748b'} />
            2. MONITOR DE SEGUIMIENTO ({incidents.filter(i => i.status === 'EN_PROCESO').length} ACTIVAS)
          </button>
        )}
      </div>

      {/* ─── PESTAÑA 1: CAPTURA Y REGISTRO DE INC ─── */}
      {moduleTab === 'capture' && canCapture && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))', gap: '1.5rem', alignItems: 'start' }}>

          {/* Formulario de Captura */}
          <div style={{
            background: 'rgba(15,23,42,0.6)',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: '1.5rem',
            padding: '1.5rem',
            backdropFilter: 'blur(12px)',
            boxShadow: '0 20px 25px -5px rgba(0,0,0,0.3)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <h3 style={{ fontSize: '1.05rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>
                <AlertTriangle size={18} color="#f43f5e" /> CAPTURA DE INCIDENCIA (INC)
              </h3>
              <span style={{ fontSize: '0.7rem', background: 'rgba(244,63,94,0.18)', border: '1px solid rgba(244,63,94,0.4)', color: '#fda4af', padding: '0.25rem 0.65rem', borderRadius: '0.5rem', fontWeight: 1000, textTransform: 'uppercase', fontFamily: 'monospace' }}>
                SIGUIENTE FOLIO: {nextPreviewFolio}
              </span>
            </div>

            {formMessage && (
              <div style={{
                padding: '0.75rem 1rem', borderRadius: '0.75rem', marginBottom: '1rem', fontSize: '0.8rem', fontWeight: 900,
                background: formMessage.type === 'error' ? 'rgba(239,68,68,0.15)' : 'rgba(34,197,94,0.15)',
                border: `1px solid ${formMessage.type === 'error' ? 'rgba(239,68,68,0.35)' : 'rgba(34,197,94,0.35)'}`,
                color: formMessage.type === 'error' ? '#f87171' : '#4ade80'
              }}>
                {formMessage.text}
              </div>
            )}

            <form onSubmit={handleCreateIncident} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {/* Fila 1: Cliente */}
              <div>
                <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                  NOMBRE DEL CLIENTE *
                </label>
                <input
                  type="text"
                  placeholder="Ej: CORPORACIÓN INDUSTRIAL SUR"
                  value={formData.cliente}
                  onChange={e => setFormData({ ...formData, cliente: e.target.value })}
                  style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none' }}
                  required
                />
              </div>

              {/* Fila 2: # Pedido + # Salida SM + Almacén Origen */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '0.85rem' }}>
                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    # DE PEDIDO *
                  </label>
                  <input
                    type="text"
                    placeholder="Ej: 30474"
                    value={formData.pedido_num}
                    onChange={e => setFormData({ ...formData, pedido_num: e.target.value })}
                    style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none' }}
                    required
                  />
                </div>

                {usesProductionOrder ? (
                  <div>
                    <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#fb923c', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                      # DE ORDEN DE PRODUCCIÓN (OP) *
                    </label>
                    <input
                      type="text"
                      placeholder="Ej: OP4520"
                      value={formData.op_folio}
                      onChange={e => setFormData({ ...formData, op_folio: e.target.value })}
                      style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1.5px solid rgba(249,115,22,0.55)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none' }}
                      required
                    />
                  </div>
                ) : (
                  <div>
                    <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#fb7185', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                      # DE SALIDA SM (ERP) *
                    </label>
                    <input
                      type="text"
                      placeholder="Ej: SM8821"
                      value={formData.sm_folio}
                      onChange={e => setFormData({ ...formData, sm_folio: e.target.value })}
                      style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(244,63,94,0.35)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none' }}
                      required
                    />
                  </div>
                )}

                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    ALMACÉN ORIGEN *
                  </label>
                  <select
                    value={formData.almacen_origen}
                    onChange={e => setFormData({ ...formData, almacen_origen: e.target.value })}
                    style={{ width: '100%', background: '#0b0e14', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none', cursor: 'pointer' }}
                    required
                  >
                    {WAREHOUSES.map(wh => <option key={wh} value={wh}>{wh}</option>)}
                  </select>
                </div>
              </div>

              {/* Fila 3: Costo del Pedido + Costo de la INC */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    COSTO DEL PEDIDO ($)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="Ej: 18500.00"
                    value={formData.costo_pedido}
                    onChange={e => setFormData({ ...formData, costo_pedido: e.target.value })}
                    style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none' }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#f59e0b', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    COSTO DE LA INC ($)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="Ej: 1250.00"
                    value={formData.costo_inc}
                    onChange={e => setFormData({ ...formData, costo_inc: e.target.value })}
                    style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(245,158,11,0.35)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none' }}
                  />
                </div>
              </div>

              {/* Fila 4: Causa de la INC + presets */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.3rem' }}>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>
                    CAUSA DE LA INC *
                  </label>
                  <span style={{ fontSize: '0.62rem', color: '#64748b', fontWeight: 800 }}>{formData.causa.length}/220 MÁX</span>
                </div>
                <input
                  type="text"
                  maxLength={220}
                  placeholder="Describe el motivo o selecciona una causa rápida abajo..."
                  value={formData.causa}
                  onChange={e => setFormData({ ...formData, causa: e.target.value.slice(0, 220) })}
                  style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none' }}
                  required
                />
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginTop: '0.45rem' }}>
                  {INC_CAUSE_PRESETS.map(preset => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setFormData(prev => ({ ...prev, causa: preset }))}
                      style={{
                        padding: '0.22rem 0.55rem', borderRadius: '0.45rem', fontSize: '0.6rem', fontWeight: 800,
                        background: 'rgba(244,63,94,0.1)', border: '1px solid rgba(244,63,94,0.25)', color: '#fda4af', cursor: 'pointer'
                      }}
                    >
                      + {preset}
                    </button>
                  ))}
                </div>
              </div>

              {/* Fila 5: Constructor Dinámico de RUTA DE PROCESOS */}
              <div style={{ background: 'rgba(2,6,23,0.7)', padding: '1rem', borderRadius: '1rem', border: '1px dashed rgba(244,63,94,0.35)', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <span style={{ fontSize: '0.7rem', fontWeight: 1000, color: '#fb7185', textTransform: 'uppercase' }}>
                    🗺️ CONSTRUCTOR DINÁMICO DE RUTA DE PROCESOS *
                  </span>
                  <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => setSelectedRoute(['ORDEN_PRODUCCION', 'AUDITORIA', 'EMPAQUE', 'ENVIO_CLIENTE'])}
                      style={{ fontSize: '0.58rem', fontWeight: 900, padding: '0.2rem 0.5rem', borderRadius: '0.4rem', background: 'rgba(249,115,22,0.16)', border: '1px solid rgba(249,115,22,0.4)', color: '#fb923c', cursor: 'pointer', textTransform: 'uppercase' }}
                    >
                      + CON OP
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedRoute(['RECOLECCION', 'SURTIMIENTO', 'AUDITORIA', 'EMPAQUE', 'ENVIO_CLIENTE'])}
                      style={{ fontSize: '0.58rem', fontWeight: 900, padding: '0.2rem 0.5rem', borderRadius: '0.4rem', background: 'rgba(20,184,166,0.16)', border: '1px solid rgba(20,184,166,0.4)', color: '#2dd4bf', cursor: 'pointer', textTransform: 'uppercase' }}
                    >
                      + CON RECOLECCIÓN
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedRoute(['SURTIMIENTO', 'AUDITORIA', 'EMPAQUE', 'ASIGNAR_RUTA'])}
                      style={{ fontSize: '0.58rem', fontWeight: 900, padding: '0.2rem 0.5rem', borderRadius: '0.4rem', background: 'rgba(99,102,241,0.18)', border: '1px solid rgba(99,102,241,0.45)', color: '#a5b4fc', cursor: 'pointer', textTransform: 'uppercase' }}
                    >
                      + ENTREGA LOCAL
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedRoute(INC_WORK_AREAS.map(a => a.key))}
                      style={{ fontSize: '0.58rem', fontWeight: 900, padding: '0.2rem 0.5rem', borderRadius: '0.4rem', background: 'rgba(59,130,246,0.15)', border: '1px solid rgba(59,130,246,0.35)', color: '#60a5fa', cursor: 'pointer', textTransform: 'uppercase' }}
                    >
                      TODAS
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedRoute([])}
                      style={{ fontSize: '0.58rem', fontWeight: 900, padding: '0.2rem 0.5rem', borderRadius: '0.4rem', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', color: '#94a3b8', cursor: 'pointer', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.2rem' }}
                    >
                      <RotateCcw size={10} /> LIMPIAR
                    </button>
                  </div>
                </div>

                {/* Selector de áreas disponibles */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                  {INC_WORK_AREAS.map(area => {
                    const active = selectedRoute.includes(area.key)
                    return (
                      <button
                        key={area.key}
                        type="button"
                        onClick={() => toggleRouteStep(area.key)}
                        style={{
                          padding: '0.4rem 0.7rem', borderRadius: '0.6rem', fontSize: '0.66rem', fontWeight: 900,
                          textTransform: 'uppercase', cursor: 'pointer', transition: 'all 0.15s',
                          background: active ? area.bg : 'rgba(255,255,255,0.03)',
                          border: `1.5px solid ${active ? area.color : 'rgba(255,255,255,0.1)'}`,
                          color: active ? 'white' : '#64748b'
                        }}
                      >
                        {active ? '✓ ' : '+ '}{area.label}
                      </button>
                    )
                  })}
                </div>

                {/* Orden dinámico de la ruta elegida */}
                {selectedRoute.length === 0 ? (
                  <p style={{ fontSize: '0.72rem', color: '#f87171', fontWeight: 800, margin: 0 }}>
                    Selecciona al menos un proceso para definir la ruta de esta incidencia.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                    <span style={{ fontSize: '0.6rem', fontWeight: 900, color: '#94a3b8', textTransform: 'uppercase' }}>
                      ORDEN DE RECORRIDO ({selectedRoute.length} ETAPAS — USA ↑/↓ PARA REORDENAR):
                    </span>
                    {selectedRoute.map((areaKey, idx) => {
                      const area = INC_AREA_MAP[areaKey]
                      return (
                        <div key={areaKey} style={{
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem',
                          padding: '0.45rem 0.7rem', borderRadius: '0.6rem',
                          background: 'rgba(255,255,255,0.03)', border: `1px solid ${area?.border || 'rgba(255,255,255,0.1)'}`
                        }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <span style={{ width: 22, height: 22, borderRadius: '50%', background: area?.color || '#3b82f6', color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.68rem', fontWeight: 1000 }}>
                              {idx + 1}
                            </span>
                            <span style={{ fontSize: '0.75rem', fontWeight: 900, color: 'white', textTransform: 'uppercase' }}>
                              {area?.label || areaKey}
                            </span>
                            {areaKey === 'ORDEN_PRODUCCION' && (
                              <span style={{ fontSize: '0.58rem', fontWeight: 900, color: '#fdba74', background: 'rgba(249,115,22,0.16)', padding: '0.1rem 0.4rem', borderRadius: '0.3rem' }}>
                                PIDE # OP
                              </span>
                            )}
                            {areaKey === 'RECOLECCION' && (
                              <span style={{ fontSize: '0.58rem', fontWeight: 900, color: '#5eead4', background: 'rgba(20,184,166,0.16)', padding: '0.1rem 0.4rem', borderRadius: '0.3rem' }}>
                                🚚 ALERTA LOGÍSTICA
                              </span>
                            )}
                            {areaKey === 'ASIGNAR_RUTA' && (
                              <span style={{ fontSize: '0.58rem', fontWeight: 900, color: '#a5b4fc', background: 'rgba(99,102,241,0.18)', padding: '0.1rem 0.4rem', borderRadius: '0.3rem' }}>
                                🚚 ENTREGA LOCAL · ALERTA LOGÍSTICA
                              </span>
                            )}
                            {areaKey === 'ENVIO_CLIENTE' && (
                              <span style={{ fontSize: '0.58rem', fontWeight: 900, color: '#fca5a5', background: 'rgba(239,68,68,0.15)', padding: '0.1rem 0.4rem', borderRadius: '0.3rem' }}>
                                SOLICITA # GUÍA
                              </span>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveRouteStep(idx, -1)}
                              title="Subir paso"
                              style={{ background: 'rgba(255,255,255,0.06)', border: 'none', color: idx === 0 ? '#334155' : '#cbd5e1', padding: '0.25rem', borderRadius: '0.35rem', cursor: idx === 0 ? 'not-allowed' : 'pointer' }}
                            >
                              <ArrowUp size={13} />
                            </button>
                            <button
                              type="button"
                              disabled={idx === selectedRoute.length - 1}
                              onClick={() => moveRouteStep(idx, 1)}
                              title="Bajar paso"
                              style={{ background: 'rgba(255,255,255,0.06)', border: 'none', color: idx === selectedRoute.length - 1 ? '#334155' : '#cbd5e1', padding: '0.25rem', borderRadius: '0.35rem', cursor: idx === selectedRoute.length - 1 ? 'not-allowed' : 'pointer' }}
                            >
                              <ArrowDown size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => toggleRouteStep(areaKey)}
                              title="Quitar paso"
                              style={{ background: 'rgba(239,68,68,0.15)', border: 'none', color: '#f87171', padding: '0.25rem', borderRadius: '0.35rem', cursor: 'pointer' }}
                            >
                              <X size={13} />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {usesRecoleccion && (
                  <div style={{ marginTop: '0.35rem', padding: '0.85rem', borderRadius: '0.85rem', background: 'rgba(20,184,166,0.1)', border: '1px solid rgba(20,184,166,0.38)', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    <div style={{ fontSize: '0.7rem', fontWeight: 900, color: '#5eead4', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      <Truck size={15} /> RECOLECCIÓN CON CLIENTE ACTIVA
                    </div>
                    <p style={{ fontSize: '0.68rem', color: '#99f6e4', fontWeight: 700, margin: 0, lineHeight: 1.35 }}>
                      {selectedRoute[0] === 'RECOLECCION'
                        ? <>Al registrar esta INC se enviará alerta automática al Buzón de Logística y se agregará en el Monitor de <b>PROCESOS EXTERNOS → RECOLECCIÓN</b> lista para imprimir la etiqueta de recolección.</>
                        : <>La alerta al Buzón de Logística y el alta en <b>PROCESOS EXTERNOS → RECOLECCIÓN</b> se activarán <b>automáticamente hasta que la INC llegue a la etapa RECOLECCIÓN</b>, protegiendo el reloj SLA de Logística.</>
                      }
                    </p>
                    <input
                      type="text"
                      maxLength={140}
                      placeholder="Dirección, contacto o horario para recolección con el cliente (opcional)..."
                      value={formData.recoleccion_notas}
                      onChange={e => setFormData({ ...formData, recoleccion_notas: e.target.value.slice(0, 140) })}
                      style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(20,184,166,0.4)', borderRadius: '0.65rem', padding: '0.55rem 0.8rem', color: 'white', fontWeight: 700, fontSize: '0.78rem', outline: 'none' }}
                    />
                  </div>
                )}

                {usesAsignarRuta && (
                  <div style={{ marginTop: '0.35rem', padding: '0.85rem', borderRadius: '0.85rem', background: 'rgba(99,102,241,0.12)', border: '1px solid rgba(99,102,241,0.42)', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    <div style={{ fontSize: '0.7rem', fontWeight: 900, color: '#a5b4fc', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      <Truck size={15} /> ASIGNAR RUTA — ENTREGA LOCAL CON CLIENTE ACTIVA
                    </div>
                    <p style={{ fontSize: '0.68rem', color: '#c7d2fe', fontWeight: 700, margin: 0, lineHeight: 1.35 }}>
                      {selectedRoute[0] === 'ASIGNAR_RUTA'
                        ? <>Al registrar esta INC se enviará alerta automática al <b>Buzón de Logística</b> para entrega local y se agregará en el Monitor de <b>PROCESOS EXTERNOS → RECOLECCIÓN</b> lista para imprimir su etiqueta.</>
                        : <>La alerta al <b>Buzón de Logística</b> y el alta en <b>PROCESOS EXTERNOS → RECOLECCIÓN</b> se enviarán <b>automáticamente hasta que la INC libere la etapa previa (ej. EMPAQUE) y pase a ASIGNAR RUTA</b>, evitando consumir antes el reloj SLA de Logística.</>
                      }
                    </p>
                    <input
                      type="text"
                      maxLength={140}
                      placeholder="Dirección, contacto o horario para entrega local con el cliente (opcional)..."
                      value={formData.entrega_local_notas}
                      onChange={e => setFormData({ ...formData, entrega_local_notas: e.target.value.slice(0, 140) })}
                      style={{ width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(99,102,241,0.45)', borderRadius: '0.65rem', padding: '0.55rem 0.8rem', color: 'white', fontWeight: 700, fontSize: '0.78rem', outline: 'none' }}
                    />
                  </div>
                )}
              </div>

              <button
                type="submit"
                disabled={formSubmitting}
                style={{
                  marginTop: '0.25rem', width: '100%', padding: '0.9rem', borderRadius: '0.875rem',
                  background: 'linear-gradient(135deg, #f43f5e, #be123c)', border: 'none', color: 'white',
                  fontWeight: 1000, fontSize: '0.85rem', textTransform: 'uppercase', letterSpacing: '0.05em',
                  cursor: formSubmitting ? 'wait' : 'pointer', boxShadow: '0 4px 15px rgba(244,63,94,0.4)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem'
                }}
              >
                <Printer size={18} /> {formSubmitting ? 'REGISTRANDO INC...' : 'REGISTRAR INC E IMPRIMIR ETIQUETA QR'}
              </button>
            </form>
          </div>

          {/* Lector QR Estricto en Captura */}
          <div style={{
            background: 'rgba(15,23,42,0.6)',
            border: '2px solid rgba(59,130,246,0.35)',
            borderRadius: '1.5rem',
            padding: '1.5rem',
            backdropFilter: 'blur(12px)',
            boxShadow: '0 20px 25px -5px rgba(0,0,0,0.3)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <h3 style={{ fontSize: '1.05rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>
                <QrCode size={18} color="#3b82f6" /> LECTOR QR DE LIBERACIÓN POR ÁREA
              </h3>
              <span style={{ fontSize: '0.62rem', background: 'rgba(239,68,68,0.2)', color: '#f87171', padding: '0.2rem 0.55rem', borderRadius: '0.45rem', fontWeight: 900, textTransform: 'uppercase' }}>
                SOLO QR COMPLETO
              </span>
            </div>

            {scanFeedback && (
              <div style={{
                padding: '0.875rem 1rem', borderRadius: '0.875rem', marginBottom: '1rem', fontSize: '0.82rem', fontWeight: 900,
                background: scanFeedback.type === 'error' ? 'rgba(239,68,68,0.15)' : scanFeedback.type === 'info' ? 'rgba(59,130,246,0.15)' : 'rgba(34,197,94,0.15)',
                border: `1px solid ${scanFeedback.type === 'error' ? 'rgba(239,68,68,0.4)' : scanFeedback.type === 'info' ? 'rgba(59,130,246,0.4)' : 'rgba(34,197,94,0.4)'}`,
                color: scanFeedback.type === 'error' ? '#f87171' : scanFeedback.type === 'info' ? '#60a5fa' : '#4ade80'
              }}>
                {scanFeedback.text}
              </div>
            )}

            <form onSubmit={handleQRScan} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div>
                <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                  CÓDIGO QR COMPLETO DE ETIQUETA INC (OBLIGATORIO)
                </label>
                <input
                  ref={captureScanInputRef}
                  type="text"
                  placeholder="ESCANEE CÓDIGO QR COMPLETO (Ej: INC-30474-SM8821-419)..."
                  value={scanCode}
                  onChange={e => setScanCode(e.target.value.replace(/['’`´]/g, '-'))}
                  style={{
                    width: '100%', background: 'rgba(2,6,23,0.9)', border: '2px solid #3b82f6', borderRadius: '0.75rem',
                    padding: '0.75rem 1rem', color: 'white', fontWeight: 1000, fontSize: '0.92rem', outline: 'none',
                    boxShadow: '0 0 15px rgba(59,130,246,0.2)'
                  }}
                />
              </div>

              <button
                type="submit"
                style={{
                  padding: '0.75rem 1.25rem', borderRadius: '0.75rem', background: 'linear-gradient(135deg,#3b82f6,#1d4ed8)',
                  border: 'none', color: 'white', fontWeight: 1000, fontSize: '0.82rem', cursor: 'pointer', textTransform: 'uppercase'
                }}
              >
                VALIDAR Y LIBERAR ETAPA ACTUAL
              </button>

              <div style={{ background: 'rgba(255,255,255,0.02)', padding: '1rem', borderRadius: '1rem', border: '1px solid rgba(255,255,255,0.06)', fontSize: '0.74rem', color: '#94a3b8', lineHeight: 1.5 }}>
                <p style={{ fontWeight: 900, color: 'white', margin: '0 0 0.4rem 0', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <ShieldAlert size={15} color="#f43f5e" /> REGLAS DE CONTROL DE PISO (INC):
                </p>
                <p style={{ margin: '0 0 0.25rem 0' }}>• <b>Solo QR completo:</b> Prohibido avanzar digitando solo # de Pedido o # de SM.</p>
                <p style={{ margin: '0 0 0.25rem 0' }}>• <b>Candado por Área:</b> Únicamente un responsable con el área asignada en <b>ADMIN → ALMACENISTAS</b> puede liberar su etapa.</p>
                <p style={{ margin: 0 }}>• <b>Cierre en ENVÍO / CLIENTE:</b> Al escanear la etapa final se solicitará obligatoriamente el <b># DE GUÍA</b>.</p>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ─── PESTAÑA 2: MONITOR DE SEGUIMIENTO ─── */}
      {moduleTab === 'monitor' && canMonitor && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>

          {/* Lector QR Rápido en Monitor */}
          <div style={{
            background: 'rgba(15,23,42,0.7)',
            border: '2px solid rgba(59,130,246,0.35)',
            borderRadius: '1.25rem',
            padding: '1.25rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.75rem'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <QrCode size={20} color="#3b82f6" />
                <span style={{ fontWeight: 1000, fontSize: '0.9rem', color: 'white', textTransform: 'uppercase' }}>
                  LECTOR QR DE INCIDENCIAS (LIBERACIÓN POR ÁREA)
                </span>
                <span style={{ fontSize: '0.62rem', background: 'rgba(239,68,68,0.2)', color: '#f87171', padding: '0.15rem 0.5rem', borderRadius: '0.4rem', fontWeight: 900 }}>
                  SOLO QR COMPLETO · CANDADO POR RESPONSABLE
                </span>
              </div>
            </div>

            {scanFeedback && (
              <div style={{
                padding: '0.75rem 1rem', borderRadius: '0.75rem', fontSize: '0.82rem', fontWeight: 900,
                background: scanFeedback.type === 'error' ? 'rgba(239,68,68,0.15)' : scanFeedback.type === 'info' ? 'rgba(59,130,246,0.15)' : 'rgba(34,197,94,0.15)',
                border: `1px solid ${scanFeedback.type === 'error' ? 'rgba(239,68,68,0.4)' : scanFeedback.type === 'info' ? 'rgba(59,130,246,0.4)' : 'rgba(34,197,94,0.4)'}`,
                color: scanFeedback.type === 'error' ? '#f87171' : scanFeedback.type === 'info' ? '#60a5fa' : '#4ade80'
              }}>
                {scanFeedback.text}
              </div>
            )}

            <form onSubmit={handleQRScan} style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
              <input
                ref={monitorScanInputRef}
                type="text"
                placeholder="ESCANEE CON PISTOLA O DIGITE CÓDIGO QR COMPLETO (Ej: INC-30474-SM8821-419)..."
                value={scanCode}
                onChange={e => setScanCode(e.target.value.replace(/['’`´]/g, '-'))}
                autoFocus
                style={{
                  flex: 1, background: 'rgba(2,6,23,0.9)', border: '2px solid #3b82f6', borderRadius: '0.75rem',
                  padding: '0.75rem 1rem', color: 'white', fontWeight: 1000, fontSize: '0.9rem', outline: 'none'
                }}
              />
              <button
                type="submit"
                style={{
                  padding: '0.75rem 1.5rem', borderRadius: '0.75rem', background: 'linear-gradient(135deg,#3b82f6,#1d4ed8)',
                  border: 'none', color: 'white', fontWeight: 1000, fontSize: '0.85rem', cursor: 'pointer', textTransform: 'uppercase', whiteSpace: 'nowrap'
                }}
              >
                LIBERAR ETAPA
              </button>
            </form>
          </div>

          {/* KPIs Superiores */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem' }}>
            <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: '1px solid rgba(244,63,94,0.25)' }}>
              <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>INCIDENCIAS ACTIVAS</span>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', marginTop: '0.2rem' }}>
                <p style={{ fontSize: '1.85rem', fontWeight: 1000, color: '#fb7185', margin: 0 }}>{activeIncidentsCount}</p>
                <span style={{ fontSize: '0.68rem', color: '#94a3b8', fontWeight: 900 }}>DE {filteredIncidents.length} EN VISTA</span>
              </div>
            </div>

            {canSeeCosts && (
              <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: '1px solid rgba(245,158,11,0.25)' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>COSTO TOTAL DE INCIDENCIAS</span>
                <p style={{ fontSize: '1.75rem', fontWeight: 1000, color: '#f59e0b', marginTop: '0.2rem', marginBottom: 0 }}>
                  {formatCurrencyMX(totalIncCost)}
                </p>
                <span style={{ fontSize: '0.62rem', color: '#64748b', fontWeight: 800 }}>
                  Pedidos asociados: {formatCurrencyMX(totalOrdersCost)}
                </span>
              </div>
            )}

            <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: '1px solid rgba(34,197,94,0.25)' }}>
              <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>COMPLETADAS</span>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', marginTop: '0.2rem' }}>
                <p style={{ fontSize: '1.85rem', fontWeight: 1000, color: '#22c55e', margin: 0 }}>{completedIncidentsCount}</p>
                <span style={{ fontSize: '0.68rem', color: '#4ade80', fontWeight: 900 }}>
                  {filteredIncidents.length > 0 ? `${Math.round((completedIncidentsCount / filteredIncidents.length) * 100)}% CERRADAS` : '0%'}
                </span>
              </div>
            </div>
          </div>

          {/* Barra de Filtros y Exportación Excel / CSV */}
          <div style={{
            background: 'rgba(15,23,42,0.6)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '1.25rem', padding: '1.15rem',
            display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.85rem'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', flex: 1 }}>
              <div style={{ position: 'relative', minWidth: '250px', flex: '1 1 250px' }}>
                <Search size={16} color="#64748b" style={{ position: 'absolute', left: '0.875rem', top: '50%', transform: 'translateY(-50%)' }} />
                <input
                  type="text"
                  placeholder="BUSCAR POR # PEDIDO, # SM, CLIENTE, QR, GUÍA..."
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  style={{
                    width: '100%', background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem',
                    padding: '0.6rem 0.875rem 0.6rem 2.4rem', color: 'white', fontWeight: 800, fontSize: '0.78rem', outline: 'none'
                  }}
                />
              </div>

              <select
                value={filterStage}
                onChange={e => setFilterStage(e.target.value)}
                style={{ background: '#0b0e14', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.6rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.78rem', outline: 'none', cursor: 'pointer' }}
              >
                <option value="ALL">TODAS LAS ETAPAS ({incidents.length})</option>
                <option value="EN_PROCESO">EN PROCESO (ACTIVAS)</option>
                {INC_WORK_AREAS.map(a => (
                  <option key={a.key} value={a.key}>EN ETAPA: {a.label}</option>
                ))}
                <option value="COMPLETADA">✅ COMPLETADAS</option>
              </select>

              <select
                value={filterWarehouse}
                onChange={e => setFilterWarehouse(e.target.value)}
                style={{ background: '#0b0e14', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.6rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.78rem', outline: 'none', cursor: 'pointer' }}
              >
                <option value="ALL">TODOS LOS ALMACENES</option>
                {WAREHOUSES.map(wh => <option key={wh} value={wh}>{wh}</option>)}
              </select>
            </div>

            {canSeeReports && (
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button
                  onClick={() => exportIncidentsReport('excel', false)}
                  style={{
                    padding: '0.65rem 1rem', borderRadius: '0.75rem', background: 'rgba(34,197,94,0.15)',
                    border: '1px solid rgba(34,197,94,0.35)', color: '#4ade80', fontWeight: 1000, fontSize: '0.74rem',
                    cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', textTransform: 'uppercase'
                  }}
                >
                  <Download size={14} /> EXPORTAR EXCEL (AUDITORÍA)
                </button>

                <button
                  onClick={() => exportIncidentsReport('excel', true)}
                  title="Descargar historial completo de todas las INC sin filtros"
                  style={{
                    padding: '0.65rem 0.9rem', borderRadius: '0.75rem', background: 'rgba(59,130,246,0.14)',
                    border: '1px solid rgba(59,130,246,0.35)', color: '#60a5fa', fontWeight: 1000, fontSize: '0.72rem',
                    cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.35rem', textTransform: 'uppercase'
                  }}
                >
                  <Download size={14} /> HISTORIAL COMPLETO
                </button>

                <button
                  onClick={() => exportIncidentsReport('csv', false)}
                  style={{
                    padding: '0.65rem 0.9rem', borderRadius: '0.75rem', background: 'rgba(255,255,255,0.05)',
                    border: '1px solid rgba(255,255,255,0.12)', color: '#cbd5e1', fontWeight: 1000, fontSize: '0.74rem',
                    cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.35rem', textTransform: 'uppercase'
                  }}
                >
                  CSV
                </button>

                {isMaster && (
                  <button
                    type="button"
                    disabled={cleaningTests}
                    onClick={handleCleanupAllIncTests}
                    title="Limpiar registros de prueba de INC y reiniciar consecutivo a INC-0001 (Solo Master)"
                    style={{
                      padding: '0.65rem 0.9rem', borderRadius: '0.75rem', background: 'rgba(239,68,68,0.14)',
                      border: '1px solid rgba(239,68,68,0.38)', color: '#f87171', fontWeight: 1000, fontSize: '0.72rem',
                      cursor: cleaningTests ? 'wait' : 'pointer', display: 'flex', alignItems: 'center', gap: '0.35rem', textTransform: 'uppercase'
                    }}
                  >
                    <Trash2 size={14} /> {cleaningTests ? 'LIMPIANDO...' : 'LIMPIAR PRUEBAS INC'}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Listado de Incidencias con Barra Visual de Progreso de RUTA */}
          <div className="glass" style={{ borderRadius: '1.25rem', overflow: 'hidden', border: '1px solid rgba(255,255,255,0.06)' }}>
            <div style={{ padding: '0.85rem 1.25rem', background: '#0b1120', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <span style={{ fontSize: '0.75rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <LayoutDashboard size={15} color="#f43f5e" />
                MONITOR DE INCIDENCIAS ({filteredIncidents.length} REGISTROS)
              </span>
              <span style={{ fontSize: '0.66rem', color: '#94a3b8', fontWeight: 800 }}>
                <b style={{ color: '#22c55e' }}>✓ Liberada</b> · <b style={{ color: '#f59e0b' }}>⏳ Etapa Actual</b> · <b style={{ color: '#64748b' }}>○ Pendiente</b>
              </span>
            </div>

            {loading ? (
              <div style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8', fontWeight: 800 }}>
                CARGANDO INCIDENCIAS...
              </div>
            ) : filteredIncidents.length === 0 ? (
              <div style={{ padding: '3rem', textAlign: 'center', color: '#64748b', fontSize: '0.85rem', fontWeight: 800 }}>
                NO SE ENCONTRARON INCIDENCIAS CON LOS FILTROS ACTUALES.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {filteredIncidents.map(inc => {
                  const route = Array.isArray(inc.ruta) ? inc.ruta : []
                  const logs = Array.isArray(inc.step_logs) ? inc.step_logs : []
                  const isDone = inc.status === 'COMPLETADA'
                  const currentIdx = Number(inc.current_step_index || 0)

                  return (
                    <div
                      key={inc.id}
                      style={{
                        padding: '1.15rem 1.25rem',
                        borderBottom: '1px solid rgba(255,255,255,0.06)',
                        borderLeft: `4px solid ${isDone ? '#22c55e' : '#f43f5e'}`,
                        background: isDone ? 'rgba(34,197,94,0.02)' : 'rgba(255,255,255,0.01)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.85rem'
                      }}
                    >
                      {/* Fila superior: Datos clave + Costos + Guía + Acciones */}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.85rem', alignItems: 'center' }}>
                        {/* # Incidencia / Pedido / SM u OP / QR / Logística */}
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                            {inc.inc_folio && (
                              <span style={{ fontSize: '0.74rem', color: '#ffffff', fontWeight: 1000, background: 'linear-gradient(135deg,#f43f5e,#be123c)', padding: '0.18rem 0.5rem', borderRadius: '0.45rem', fontFamily: 'monospace' }}>
                                {inc.inc_folio}
                              </span>
                            )}
                            <span style={{ fontSize: '0.88rem', color: '#38bdf8', fontWeight: 1000, background: 'rgba(2,132,199,0.15)', border: '1px solid rgba(2,132,199,0.35)', padding: '0.18rem 0.5rem', borderRadius: '0.45rem', fontFamily: 'monospace' }}>
                              #{inc.pedido_num}
                            </span>
                            {inc.op_folio ? (
                              <span style={{ fontSize: '0.72rem', color: '#fdba74', fontWeight: 1000, background: 'rgba(249,115,22,0.16)', border: '1px solid rgba(249,115,22,0.4)', padding: '0.18rem 0.5rem', borderRadius: '0.45rem', fontFamily: 'monospace' }}>
                                OP: {inc.op_folio}
                              </span>
                            ) : (
                              <span style={{ fontSize: '0.72rem', color: '#fda4af', fontWeight: 1000, background: 'rgba(244,63,94,0.15)', border: '1px solid rgba(244,63,94,0.35)', padding: '0.18rem 0.5rem', borderRadius: '0.45rem', fontFamily: 'monospace' }}>
                                SM: {inc.sm_folio}
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: '0.62rem', color: '#64748b', fontWeight: 800, marginTop: '0.25rem', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                            {inc.id}
                          </div>
                          {(inc.linked_recoleccion_id || inc.linked_entrega_id || (!isDone && route.includes('ASIGNAR_RUTA')) || (!isDone && route.includes('RECOLECCION'))) && (
                            <div style={{ marginTop: '0.25rem', display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                              {inc.linked_recoleccion_id ? (
                                <span style={{ fontSize: '0.6rem', color: '#5eead4', fontWeight: 900, background: 'rgba(20,184,166,0.14)', border: '1px solid rgba(20,184,166,0.38)', padding: '0.12rem 0.45rem', borderRadius: '0.35rem', fontFamily: 'monospace', display: 'inline-block' }}>
                                  🚚 RECOLECCIÓN: {inc.linked_recoleccion_id}
                                </span>
                              ) : (!isDone && route.includes('RECOLECCION')) && (
                                <span style={{ fontSize: '0.58rem', color: '#94a3b8', fontWeight: 800, background: 'rgba(20,184,166,0.08)', border: '1px dashed rgba(20,184,166,0.35)', padding: '0.12rem 0.45rem', borderRadius: '0.35rem', display: 'inline-block' }}>
                                  🕒 RECOLECCIÓN PROGRAMADA (ALERTA AL LLEGAR A ETAPA)
                                </span>
                              )}
                              {inc.linked_entrega_id ? (
                                <span style={{ fontSize: '0.6rem', color: '#a5b4fc', fontWeight: 900, background: 'rgba(99,102,241,0.16)', border: '1px solid rgba(99,102,241,0.42)', padding: '0.12rem 0.45rem', borderRadius: '0.35rem', fontFamily: 'monospace', display: 'inline-block' }}>
                                  🚚 ENTREGA LOCAL: {inc.linked_entrega_id}
                                </span>
                              ) : (!isDone && route.includes('ASIGNAR_RUTA')) && (
                                <span style={{ fontSize: '0.58rem', color: '#c7d2fe', fontWeight: 800, background: 'rgba(99,102,241,0.08)', border: '1px dashed rgba(99,102,241,0.4)', padding: '0.12rem 0.45rem', borderRadius: '0.35rem', display: 'inline-block' }}>
                                  🕒 ENTREGA LOCAL PROGRAMADA (ALERTA AL LLEGAR A ASIGNAR RUTA)
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Cliente / Almacén */}
                        <div>
                          <div style={{ fontSize: '0.82rem', color: 'white', fontWeight: 900, textTransform: 'uppercase', lineHeight: 1.25 }}>
                            {inc.cliente}
                          </div>
                          <div style={{ fontSize: '0.64rem', color: '#94a3b8', fontWeight: 800, marginTop: '0.2rem' }}>
                            ALMACÉN: <b style={{ color: '#e2e8f0' }}>{inc.almacen_origen}</b> · {formatDateTimeMX(inc.created_at)}
                          </div>
                        </div>

                        {/* Causa */}
                        <div>
                          <span style={{ fontSize: '0.6rem', fontWeight: 900, color: '#64748b', textTransform: 'uppercase' }}>CAUSA DE LA INC:</span>
                          <div style={{ fontSize: '0.74rem', color: '#fda4af', fontWeight: 800, lineHeight: 1.3, marginTop: '0.1rem' }}>
                            {inc.causa}
                          </div>
                        </div>

                        {/* Costos (si tiene permiso) */}
                        {canSeeCosts && (
                          <div style={{ fontSize: '0.72rem', lineHeight: 1.45 }}>
                            <div style={{ color: '#94a3b8', fontWeight: 800 }}>
                              Pedido: <b style={{ color: '#e2e8f0' }}>{formatCurrencyMX(inc.costo_pedido)}</b>
                            </div>
                            <div style={{ color: '#fbbf24', fontWeight: 1000 }}>
                              Costo INC: {formatCurrencyMX(inc.costo_inc)}
                            </div>
                          </div>
                        )}

                        {/* Estatus / Guía / Imprimir */}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <div style={{ textAlign: 'right' }}>
                            <span style={{
                              display: 'inline-block', padding: '0.25rem 0.6rem', borderRadius: '0.5rem', fontSize: '0.64rem', fontWeight: 1000, textTransform: 'uppercase',
                              background: isDone ? 'rgba(34,197,94,0.16)' : 'rgba(245,158,11,0.16)',
                              color: isDone ? '#4ade80' : '#fbbf24',
                              border: `1px solid ${isDone ? 'rgba(34,197,94,0.4)' : 'rgba(245,158,11,0.4)'}`
                            }}>
                              {isDone ? '✅ COMPLETADA' : `⏳ EN: ${getIncAreaLabel(inc.current_area)}`}
                            </span>
                            {inc.numero_guia && (
                              <div style={{ fontSize: '0.66rem', color: '#34d399', fontWeight: 900, marginTop: '0.25rem', fontFamily: 'monospace' }}>
                                GUÍA: {inc.numero_guia}
                              </div>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => setSelectedLabelRecord(inc)}
                            title="VER / REIMPRIMIR ETIQUETA TSC"
                            style={{
                              background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.14)', color: 'white',
                              borderRadius: '0.55rem', padding: '0.5rem 0.65rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.3rem',
                              fontSize: '0.65rem', fontWeight: 900, textTransform: 'uppercase'
                            }}
                          >
                            <Printer size={14} /> ETIQUETA
                          </button>

                          {isMaster && (
                            <button
                              type="button"
                              onClick={() => handleDeleteSingleIncident(inc)}
                              title="ELIMINAR INCIDENCIA Y SUS ALERTAS VINCULADAS (SOLO MASTER)"
                              style={{
                                background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#f87171',
                                borderRadius: '0.55rem', padding: '0.5rem', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center'
                              }}
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Barra Visual de Progreso de la RUTA */}
                      <div style={{
                        background: 'rgba(2,6,23,0.6)',
                        borderRadius: '0.85rem',
                        padding: '0.7rem 0.9rem',
                        border: '1px solid rgba(255,255,255,0.05)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        flexWrap: 'wrap'
                      }}>
                        <span style={{ fontSize: '0.6rem', fontWeight: 1000, color: '#64748b', textTransform: 'uppercase', marginRight: '0.25rem' }}>
                          RUTA:
                        </span>
                        {route.map((areaKey, idx) => {
                          const logEntry = logs.find(l => l.area === areaKey)
                          const isCompletedStep = Boolean(logEntry) || idx < currentIdx || isDone
                          const isCurrentStep = !isDone && idx === currentIdx
                          const areaObj = INC_AREA_MAP[areaKey]

                          return (
                            <div key={`${inc.id}-${areaKey}-${idx}`} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                              <div style={{
                                padding: '0.35rem 0.65rem',
                                borderRadius: '0.6rem',
                                background: isCompletedStep ? 'rgba(34,197,94,0.14)' : isCurrentStep ? 'rgba(245,158,11,0.18)' : 'rgba(255,255,255,0.03)',
                                border: `1.5px solid ${isCompletedStep ? 'rgba(34,197,94,0.45)' : isCurrentStep ? '#f59e0b' : 'rgba(255,255,255,0.08)'}`,
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '0.1rem'
                              }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.66rem', fontWeight: 1000, color: isCompletedStep ? '#4ade80' : isCurrentStep ? '#fbbf24' : '#64748b' }}>
                                  {isCompletedStep ? <CheckCircle size={12} /> : isCurrentStep ? <Clock size={12} /> : <span>○</span>}
                                  <span>{areaObj?.label || areaKey}</span>
                                </div>
                                {logEntry && (
                                  <span style={{ fontSize: '0.56rem', color: '#cbd5e1', fontWeight: 700 }}>
                                    {logEntry.user_name} · {formatDateDDMMYYYY(logEntry.scanned_at)} {formatTimeHHMMSS(logEntry.scanned_at).slice(0, 5)}
                                  </span>
                                )}
                                {isCurrentStep && (
                                  <span style={{ fontSize: '0.55rem', color: '#fde68a', fontWeight: 800 }}>
                                    ESPERANDO ESCANEO
                                  </span>
                                )}
                              </div>
                              {idx < route.length - 1 && (
                                <span style={{ color: isCompletedStep ? '#22c55e' : '#475569', fontWeight: 1000, fontSize: '0.75rem' }}>→</span>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ─── MODAL: CAPTURA DE # DE GUÍA AL LIBERAR ENVÍO / CLIENTE ─── */}
      {showGuideModal && pendingGuideRecord && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(12px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 170, padding: '1rem'
        }}>
          <div style={{
            background: '#0f172a', border: '2px solid #22c55e', borderRadius: '1.5rem', padding: '2rem', width: '100%', maxWidth: '450px',
            boxShadow: '0 25px 50px -12px rgba(34,197,94,0.4)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
              <h3 style={{ fontSize: '1.05rem', fontWeight: 1000, color: '#4ade80', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>
                <Truck size={20} color="#22c55e" /> CIERRE DE INC — CAPTURA DE # DE GUÍA
              </h3>
              <button onClick={() => { setShowGuideModal(false); setPendingGuideRecord(null); refocusScanner(); }} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer' }}>
                <X size={20} />
              </button>
            </div>

            <div style={{ background: 'rgba(255,255,255,0.04)', borderRadius: '1rem', padding: '0.875rem', marginBottom: '1.25rem', fontSize: '0.78rem', color: '#94a3b8' }}>
              <p style={{ margin: 0 }}><strong style={{ color: 'white' }}>Incidencia / QR:</strong> {pendingGuideRecord.inc_folio ? `${pendingGuideRecord.inc_folio} · ` : ''}{pendingGuideRecord.id}</p>
              <p style={{ margin: '0.25rem 0 0 0' }}><strong style={{ color: 'white' }}>Pedido / {pendingGuideRecord.op_folio ? 'OP' : 'SM'}:</strong> #{pendingGuideRecord.pedido_num} · {pendingGuideRecord.op_folio ? `OP #${pendingGuideRecord.op_folio}` : `SM #${pendingGuideRecord.sm_folio}`}</p>
              <p style={{ margin: '0.25rem 0 0 0' }}><strong style={{ color: 'white' }}>Cliente:</strong> {pendingGuideRecord.cliente}</p>
            </div>

            <form onSubmit={handleConfirmGuide} style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div>
                <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#4ade80', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                  # DE GUÍA DE ENVÍO (OBLIGATORIO) *
                </label>
                <input
                  type="text"
                  autoFocus
                  required
                  placeholder="Ej: DHL-789456123 / ESTAFETA-00412..."
                  value={guideNumber}
                  onChange={e => setGuideNumber(e.target.value)}
                  style={{ width: '100%', background: 'rgba(2,6,23,0.9)', border: '2px solid rgba(34,197,94,0.5)', borderRadius: '0.75rem', padding: '0.7rem 0.9rem', color: 'white', fontWeight: 900, fontSize: '0.95rem', outline: 'none' }}
                />
              </div>

              <div>
                <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                  PAQUETERÍA / NOTA DE ENTREGA (OPCIONAL)
                </label>
                <input
                  type="text"
                  placeholder="Ej: Paquetería Estafeta / Entregado en mostrador..."
                  value={guideNotes}
                  onChange={e => setGuideNotes(e.target.value)}
                  style={{ width: '100%', background: 'rgba(2,6,23,0.9)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '0.75rem', padding: '0.65rem 0.9rem', color: 'white', fontWeight: 700, fontSize: '0.85rem', outline: 'none' }}
                />
              </div>

              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.25rem' }}>
                <button
                  type="button"
                  onClick={() => { setShowGuideModal(false); setPendingGuideRecord(null); refocusScanner(); }}
                  style={{ flex: 1, padding: '0.75rem', borderRadius: '0.75rem', background: 'rgba(255,255,255,0.06)', color: '#94a3b8', fontWeight: 900, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}
                >
                  CANCELAR
                </button>
                <button
                  type="submit"
                  disabled={guideSaving || !guideNumber.trim()}
                  style={{
                    flex: 2, padding: '0.75rem', borderRadius: '0.75rem', border: 'none',
                    cursor: (guideSaving || !guideNumber.trim()) ? 'not-allowed' : 'pointer',
                    background: guideNumber.trim() ? 'linear-gradient(135deg,#22c55e,#15803d)' : 'rgba(255,255,255,0.06)',
                    color: guideNumber.trim() ? 'white' : '#475569', fontWeight: 1000, fontSize: '0.82rem', textTransform: 'uppercase'
                  }}
                >
                  {guideSaving ? 'CERRANDO INC...' : '✅ CONFIRMAR ENTREGA Y COMPLETAR'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ─── MODAL: VISTA PREVIA E IMPRESIÓN DE ETIQUETA INC (TSC / NAVEGADOR) ─── */}
      {selectedLabelRecord && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.82)', backdropFilter: 'blur(10px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 160, padding: '1rem'
        }}>
          <div style={{
            background: 'white', color: 'black', borderRadius: '1.5rem', padding: '1.75rem', width: '100%', maxWidth: '580px', textAlign: 'center',
            boxShadow: '0 25px 50px -12px rgba(0,0,0,0.8)'
          }}>
            <div style={{ borderBottom: '2px solid black', paddingBottom: '0.75rem', marginBottom: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 1000, fontSize: '1.05rem' }}>AIRMAN WMS — ETIQUETA INCIDENCIA (INC)</span>
              <button onClick={() => setSelectedLabelRecord(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontWeight: 900, fontSize: '1.1rem' }}>✕</button>
            </div>

            <div id="printable-inc-label-content" style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '1rem 1.25rem',
              border: '2px dashed #94a3b8',
              borderRadius: '0.75rem',
              background: '#ffffff',
              color: '#000000',
              fontFamily: 'Arial, sans-serif',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              textAlign: 'left',
              gap: '8px'
            }}>
              {/* Encabezado */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', borderBottom: '3pt solid #000', paddingBottom: '3px' }}>
                <span style={{ fontWeight: 950, fontSize: '13pt', textTransform: 'uppercase' }}>
                  AIRMAN WMS - INCIDENCIA {selectedLabelRecord.inc_folio ? `(${selectedLabelRecord.inc_folio})` : '(INC)'}
                </span>
                <span style={{ fontWeight: 800, fontSize: '10.5pt' }}>
                  {formatDateDDMMYYYY(selectedLabelRecord.created_at)}
                </span>
              </div>

              {/* Cuerpo izquierdo + QR derecho */}
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' }}>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
                  <div style={{ fontSize: '11.5pt', fontWeight: 1000 }}>
                    PEDIDO: #{selectedLabelRecord.pedido_num} &nbsp;|&nbsp; {selectedLabelRecord.op_folio ? `OP: #${selectedLabelRecord.op_folio}` : `SM (ERP): #${selectedLabelRecord.sm_folio}`} &nbsp;|&nbsp; ALMACÉN: {selectedLabelRecord.almacen_origen}
                  </div>
                  <div style={{ fontSize: '10pt', wordBreak: 'break-word' }}>
                    <b>CLIENTE:</b> <span style={{ fontWeight: 800 }}>{selectedLabelRecord.cliente}</span>
                  </div>
                  <div style={{ fontSize: '9.5pt', wordBreak: 'break-word' }}>
                    <b>CAUSA:</b> <span style={{ fontWeight: 700 }}>{selectedLabelRecord.causa}</span>
                  </div>

                  {/* Ruta de procesos a seguir */}
                  <div style={{ marginTop: '4px', border: '1.5pt solid #000', borderRadius: '4px', padding: '5px 8px', background: '#f8fafc' }}>
                    <div style={{ fontSize: '8.5pt', fontWeight: 950, marginBottom: '3px', textTransform: 'uppercase' }}>
                      RUTA DE PROCESOS A SEGUIR:
                    </div>
                    <div style={{ fontSize: '8.5pt', fontWeight: 800, lineHeight: 1.45, wordBreak: 'break-word' }}>
                      {(selectedLabelRecord.ruta || []).map(k => `[ ] ${getIncAreaLabel(k)}`).join('  →  ')}
                    </div>
                  </div>
                </div>

                {/* Bloque derecho QR */}
                <div style={{ width: '125px', flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                  <QRCodeSVG value={selectedLabelRecord.id} size={108} level="M" includeMargin={false} />
                  <span style={{ fontSize: '7pt', fontWeight: 900, marginTop: '4px', textAlign: 'center', wordBreak: 'break-all' }}>
                    {selectedLabelRecord.id}
                  </span>
                </div>
              </div>

              <div style={{ borderTop: '2pt solid #000', paddingTop: '4px', display: 'flex', justifyContent: 'space-between', fontSize: '8pt', fontWeight: 900 }}>
                <span>ESCANEAR QR COMPLETO EN CADA ÁREA</span>
                <span>⚠️ CUIDAR LA VISIBILIDAD DE LA ETIQUETA</span>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '0.75rem', marginTop: '1.25rem', flexWrap: 'wrap' }}>
              <button
                onClick={() => triggerIncidentPrint(selectedLabelRecord)}
                style={{
                  flex: 1, padding: '0.75rem', borderRadius: '0.75rem', background: '#f43f5e', color: 'white',
                  fontWeight: 1000, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem'
                }}
              >
                <Printer size={16} /> IMPRESIÓN DIRECTA TSC (4"x2")
              </button>
              <button
                onClick={() => window.print()}
                style={{ padding: '0.75rem 1rem', borderRadius: '0.75rem', background: '#3b82f6', color: 'white', fontWeight: 1000, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}
              >
                📄 VÍA NAVEGADOR
              </button>
              <button
                onClick={() => setSelectedLabelRecord(null)}
                style={{ padding: '0.75rem 1rem', borderRadius: '0.75rem', background: '#e2e8f0', color: '#1e293b', fontWeight: 900, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}
              >
                CERRAR
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        @page {
          size: 150mm 100mm;
          margin: 0;
        }
        @media print {
          html, body {
            width: 150mm !important;
            height: 100mm !important;
            margin: 0 !important;
            padding: 0 !important;
            overflow: hidden !important;
            background: white !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          body * { visibility: hidden !important; }
          #printable-inc-label-content, #printable-inc-label-content * { visibility: visible !important; }
          #printable-inc-label-content {
            position: absolute !important;
            left: 0 !important;
            top: 0 !important;
            width: 150mm !important;
            height: 100mm !important;
            margin: 0 !important;
            padding: 5mm 8mm !important;
            box-sizing: border-box !important;
            border: none !important;
            background: white !important;
            color: black !important;
            display: flex !important;
            flex-direction: column !important;
            justify-content: space-between !important;
            overflow: hidden !important;
          }
        }
      `}</style>
    </div>
  )
}
