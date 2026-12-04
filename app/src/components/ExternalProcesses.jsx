import { useState, useEffect, useRef } from 'react'
import { supabase } from '../supabaseClient'
import { db } from '../firebase'
import { collection, addDoc, doc, setDoc, deleteDoc, query, where, onSnapshot, updateDoc, orderBy, getDocs } from 'firebase/firestore'
import { useAuth } from '../context/AuthContext'
import { printLabel, connectPrinter, printLabelMultiBox } from '../utils/printer'
import { QRCodeSVG } from 'qrcode.react'
import * as XLSX from 'xlsx'
import { Search, Printer, Download, Plus, Trash2, Lock, X, FileText, QrCode, LayoutDashboard, DollarSign, AlertTriangle, Bell, CheckCircle, Clock, Package, Truck, Send } from 'lucide-react'

const STRICT_QR_REGEX = /^EXT-(ARR|SER|BOR|REC)-([A-Z0-9]+(?:-[A-Z0-9]+)*)-(\d{3,})$/
const ONE_BUSINESS_DAY_MS = 24 * 60 * 60 * 1000

// Reglas de SLA máximo en días hábiles (Lunes a Viernes) por submódulo
const SECTION_SLA_CONFIG = {
  RECOLECCION: { maxBusinessDays: 2, warningBusinessDays: 1, label: 'Máx. 2 días hábiles (L-V)' },
  ARREGLOS:    { maxBusinessDays: 7, warningBusinessDays: 5, label: 'Máx. 7 días hábiles (L-V)' },
  BORDADO:     { maxBusinessDays: 7, warningBusinessDays: 5, label: 'Máx. 7 días hábiles (L-V)' },
  SERIGRAFIA:  { maxBusinessDays: 11, warningBusinessDays: 8, label: 'Máx. 11 días hábiles (L-V)' },
}

const getSectionSlaConfig = (section) => SECTION_SLA_CONFIG[section] || SECTION_SLA_CONFIG.ARREGLOS

const SECTION_LABELS = {
  ARREGLOS: 'ARREGLOS',
  SERIGRAFIA: 'SERIGRAFÍA',
  BORDADO: 'BORDADO',
  RECOLECCION: 'RECOLECCIÓN',
  INC: 'INC (INCIDENCIAS)',
}

const formatDateDDMMYYYY = (dateInput) => {
  const d = dateInput ? new Date(dateInput) : new Date()
  if (isNaN(d.getTime())) return ''
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`
}

/**
 * Calcula el tiempo transcurrido en milisegundos contando EXCLUSIVAMENTE
 * días hábiles de lunes a viernes (excluye por completo sábados y domingos).
 */
const calculateBusinessMs = (startInput, endInput) => {
  if (!startInput || !endInput) return null
  const start = new Date(startInput)
  const end = new Date(endInput)
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return null
  if (end <= start) return 0

  let totalMs = 0
  let cursor = new Date(start.getTime())
  let safetyDays = 0

  while (cursor < end && safetyDays < 3650) {
    const dayOfWeek = cursor.getDay() // 0 = Domingo, 1..5 = Lunes..Viernes, 6 = Sábado
    const nextMidnight = new Date(
      cursor.getFullYear(),
      cursor.getMonth(),
      cursor.getDate() + 1,
      0, 0, 0, 0
    )
    const segmentEnd = nextMidnight < end ? nextMidnight : end

    if (dayOfWeek >= 1 && dayOfWeek <= 5) {
      totalMs += (segmentEnd.getTime() - cursor.getTime())
    }

    cursor = segmentEnd
    safetyDays += 1
  }

  return totalMs
}

const formatBusinessDuration = (ms) => {
  if (typeof ms !== 'number' || isNaN(ms) || ms < 0) return '—'
  if (ms === 0) return '0m háb.'
  const totalMins = Math.floor(ms / 60000)
  if (totalMins < 60) return `${Math.max(1, totalMins)}m háb.`
  const totalHours = Math.floor(totalMins / 60)
  const mins = totalMins % 60
  if (totalHours < 24) return mins > 0 ? `${totalHours}h ${mins}m háb.` : `${totalHours}h háb.`
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return remHours > 0 ? `${days}d ${remHours}h háb.` : `${days}d háb.`
}

// Semáforo dinámico en días hábiles (L-V) según submódulo activo
const getReactionSla = (businessMs, section, isCompleted = false) => {
  const cfg = getSectionSlaConfig(section)
  const maxMs = cfg.maxBusinessDays * ONE_BUSINESS_DAY_MS
  const warnMs = cfg.warningBusinessDays * ONE_BUSINESS_DAY_MS

  if (typeof businessMs !== 'number' || isNaN(businessMs) || businessMs < 0) {
    return { level: 'ontime', label: 'A TIEMPO', color: '#22c55e', bg: 'rgba(34,197,94,0.14)', border: 'rgba(34,197,94,0.35)' }
  }
  if (businessMs > maxMs) {
    return {
      level: 'overdue',
      label: `RETRASO (>${cfg.maxBusinessDays}D HÁB.)`,
      color: '#ef4444',
      bg: 'rgba(239,68,68,0.18)',
      border: 'rgba(239,68,68,0.5)'
    }
  }
  if (isCompleted) {
    return {
      level: 'ontime',
      label: 'A TIEMPO (EN SLA)',
      color: '#22c55e',
      bg: 'rgba(34,197,94,0.14)',
      border: 'rgba(34,197,94,0.35)'
    }
  }
  if (businessMs > warnMs) {
    return {
      level: 'warning',
      label: `POR VENCER (${cfg.warningBusinessDays}-${cfg.maxBusinessDays}D)`,
      color: '#f59e0b',
      bg: 'rgba(245,158,11,0.15)',
      border: 'rgba(245,158,11,0.4)'
    }
  }
  return {
    level: 'ontime',
    label: 'A TIEMPO',
    color: '#22c55e',
    bg: 'rgba(34,197,94,0.14)',
    border: 'rgba(34,197,94,0.35)'
  }
}

const parseRecoleccionMeta = (record) => {
  if (!record?.procesos_detalle) return null
  try {
    const parsed = typeof record.procesos_detalle === 'string' ? JSON.parse(record.procesos_detalle) : record.procesos_detalle
    if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') return parsed
  } catch (e) {}
  return null
}

export default function ExternalProcesses() {
  const { user, profile, isAdmin, hasPermission, activeWarehouse } = useAuth()
  const [activeSection, setActiveSection] = useState('ARREGLOS') // 'ARREGLOS' | 'SERIGRAFIA' | 'BORDADO' | 'RECOLECCION'
  const [moduleTab, setModuleTab] = useState('capture') // 'capture' | 'monitor' | 'inbox'
  const [monitorStageTab, setMonitorStageTab] = useState('capturados') // 'capturados' | 'en_transito' | 'recepcion'
  const [showCancelledOnly, setShowCancelledOnly] = useState(false)
  const [nowTick, setNowTick] = useState(Date.now())

  // Scanner refs para mantener foco continuo tras cada lectura
  const captureScanInputRef = useRef(null)
  const monitorScanInputRef = useRef(null)

  // Granular Permission Checks
  const isMaster = profile?.role === 'master' || isAdmin
  const canCapture = isMaster || profile?.permissions?.external_processes_capture === true
  const canMonitor = isMaster || profile?.permissions?.external_processes_monitor === true || (!profile?.permissions?.external_processes_capture && profile?.permissions?.external_processes === true)
  const canSeeCosts = isMaster || hasPermission('external_processes_costs')
  const canSeeReports = isMaster || hasPermission('external_processes_reports')
  
  // Process Type Specific Permissions
  const canSeeArreglos = isMaster || profile?.permissions?.external_processes_arreglos !== false
  const canSeeSerigrafia = isMaster || profile?.permissions?.external_processes_serigrafia === true
  const canSeeBordado = isMaster || profile?.permissions?.external_processes_bordado === true
  const canSeeRecoleccion = isMaster || profile?.permissions?.external_processes_recoleccion === true
  const canQuoteManual = isMaster || profile?.permissions?.external_processes_manual_quote === true
  // Authorization permission (Designador / Pablo Rentería role)
  const canAuthorize = isMaster || hasPermission('external_processes_authorize')

  // Printer State
  const [printerConnected, setPrinterConnected] = useState(false)
  const [printerMsg, setPrinterMsg] = useState(null)

  // Data states
  const [records, setRecords] = useState([])
  const [suppliers, setSuppliers] = useState([])
  const [processTypes, setProcessTypes] = useState([])
  const [loading, setLoading] = useState(true)

  // Audio feedback helper for QR scanner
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
        osc.frequency.setValueAtTime(880, ctx.currentTime) // A5
        gain.gain.setValueAtTime(0.15, ctx.currentTime)
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.15)
        osc.start()
        osc.stop(ctx.currentTime + 0.15)
      } else if (type === 'error') {
        osc.frequency.setValueAtTime(300, ctx.currentTime)
        gain.gain.setValueAtTime(0.2, ctx.currentTime)
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3)
        osc.start()
        osc.stop(ctx.currentTime + 0.3)
      }
    } catch (e) {}
  }

  // Deduplicate array of records by unique ID
  const deduplicateRecords = (arr) => {
    if (!Array.isArray(arr)) return []
    const map = new Map()
    for (const item of arr) {
      if (item && item.id) {
        if (!map.has(item.id)) {
          map.set(item.id, item)
        } else {
          map.set(item.id, { ...map.get(item.id), ...item })
        }
      }
    }
    return Array.from(map.values())
  }

  // Normalizador estricto de códigos QR completos (corrige mapeo de teclado ES/LATAM: ' -> - y rechaza entradas incompletas)
  const normalizeScannedCode = (input) => {
    if (!input) return { raw: '', clean: '', isValidFullQR: false, sectionCode: '', normalizedId: '', pedidoNum: '' }

    const raw = String(input).trim().replace(/[\r\n\t]/g, '')

    // 1. Convertir comillas/apóstrofes, acentos, guiones bajos o espacios generados por teclado físico a guion estándar '-'
    const clean = raw
      .replace(/['’`´_]/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .toUpperCase()

    // 2. Validación ESTRICTA del formato QR completo: EXT-(ARR|SER|BOR|REC)-<PEDIDO>-<SUFIJO_3+_DIGITOS>
    const match = clean.match(STRICT_QR_REGEX)
    if (!match) {
      return { raw, clean, isValidFullQR: false, sectionCode: '', normalizedId: '', pedidoNum: '' }
    }

    const sectionCode = match[1].toUpperCase()
    const pedidoNum = match[2].toUpperCase()
    const suffix = match[3]
    const normalizedId = `EXT-${sectionCode}-${pedidoNum}-${suffix}`

    return { raw, clean, isValidFullQR: true, sectionCode, normalizedId, pedidoNum }
  }

  // Mantener el foco continuo en el lector QR activo
  const refocusScanner = () => {
    setTimeout(() => {
      if (moduleTab === 'monitor' && monitorScanInputRef.current) {
        monitorScanInputRef.current.focus()
      } else if (moduleTab === 'capture' && captureScanInputRef.current) {
        captureScanInputRef.current.focus()
      }
    }, 50)
  }

  // Form state for order header
  const [formData, setFormData] = useState({
    pedido_num: '',
    cliente: '',
    proveedor_nombre: '',
    numero_cotizacion: '',
    observaciones: '',
  })

  // State for multiple processes attached to current order
  const [tempProcessName, setTempProcessName] = useState('')
  const [tempProcessPiezas, setTempProcessPiezas] = useState('')
  const [addedProcesses, setAddedProcesses] = useState([])

  // Modal for Manual Quote (Serigrafia / Manual Price)
  const [showQuoteModal, setShowQuoteModal] = useState(false)
  const [quotePrice, setQuotePrice] = useState('')
  const [pendingQuoteItem, setPendingQuoteItem] = useState(null)

  const [formSubmitting, setFormSubmitting] = useState(false)
  const [formMessage, setFormMessage] = useState(null)

  // Scanner state
  const [scanCode, setScanCode] = useState('')
  const [scanFeedback, setScanFeedback] = useState(null)

  // Modals
  const [showCatalogModal, setShowCatalogModal] = useState(false)
  const [selectedLabelRecord, setSelectedLabelRecord] = useState(null)

  // Catalog management form states
  const [catalogTab, setCatalogTab] = useState('procesos') // 'procesos' | 'proveedores'
  const [newProcessName, setNewProcessName] = useState('')
  const [newProcessCost, setNewProcessCost] = useState('')
  const [newSupplierName, setNewSupplierName] = useState('')
  const [newSupplierContact, setNewSupplierContact] = useState('')

  // Filter states
  const [searchTerm, setSearchTerm] = useState('')
  const [filterSupplier, setFilterSupplier] = useState('ALL')
  const [filterStatus, setFilterStatus] = useState('ALL')

  // Notification / Inbox state
  const [notifications, setNotifications] = useState([])
  const [inboxFilter, setInboxFilter] = useState('ALL') // 'ALL' | 'ASIGNACION_PENDIENTE' | 'LISTO_PARA_IMPRIMIR'
  const [selectedNotification, setSelectedNotification] = useState(null) // notification being resolved
  const [showAssignModal, setShowAssignModal] = useState(false) // Designador assignment modal
  const [assignProveedor, setAssignProveedor] = useState('')
  const [assignCostoPorPrenda, setAssignCostoPorPrenda] = useState('')
  const [assignSaving, setAssignSaving] = useState(false)

  // Multi-box print state
  const [showBoxModal, setShowBoxModal] = useState(false)
  const [boxCount, setBoxCount] = useState(1)
  const [pendingPrintRecord, setPendingPrintRecord] = useState(null)
  const [boxPrintProgress, setBoxPrintProgress] = useState(null) // 0-100

  // Cancel process modal state
  const [showCancelModal, setShowCancelModal] = useState(false)
  const [pendingCancelRecord, setPendingCancelRecord] = useState(null)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelSubmitting, setCancelSubmitting] = useState(false)
  const [cancelError, setCancelError] = useState(null)

  // Catalog feedback state
  const [catalogMsg, setCatalogMsg] = useState(null)

  // Modal: Programar Ruta / Alerta de Logística desde ARREGLOS, SERIGRAFÍA o BORDADO
  const [showLogisticsModal, setShowLogisticsModal] = useState(false)
  const [logisticsSourceRecord, setLogisticsSourceRecord] = useState(null)
  const [logisticsRouteType, setLogisticsRouteType] = useState('RECOLECCION') // 'ENTREGA' | 'RECOLECCION'
  const [logisticsSupplier, setLogisticsSupplier] = useState('')
  const [logisticsNotes, setLogisticsNotes] = useState('')
  const [logisticsSaving, setLogisticsSaving] = useState(false)
  const [logisticsCreatedRoute, setLogisticsCreatedRoute] = useState(null)

  // Actualiza reloj cada 60 s para métricas de tiempo de reacción en vivo
  useEffect(() => {
    const interval = setInterval(() => setNowTick(Date.now()), 60000)
    return () => clearInterval(interval)
  }, [])

  // Auto-seleccionar sección permitida si el usuario solo opera RECOLECCIÓN / SERIGRAFÍA / BORDADO
  useEffect(() => {
    if (activeSection === 'ARREGLOS' && !canSeeArreglos) {
      if (canSeeRecoleccion) setActiveSection('RECOLECCION')
      else if (canSeeSerigrafia) setActiveSection('SERIGRAFIA')
      else if (canSeeBordado) setActiveSection('BORDADO')
    }
  }, [activeSection, canSeeArreglos, canSeeRecoleccion, canSeeSerigrafia, canSeeBordado])

  // Auto-switch tab if user lacks capture permission
  useEffect(() => {
    if (!canCapture && canMonitor && moduleTab === 'capture') {
      setModuleTab('monitor')
    }
  }, [canCapture, canMonitor, moduleTab])

  // Initial load & real-time subscriptions
  useEffect(() => {
    fetchInitialData()

    // 1. Realtime channel for external_processes in Supabase
    const channel1 = supabase
      .channel(`external_processes_${activeSection}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'external_processes' }, () => {
        fetchRecords()
      })
      .subscribe()

    // 2. Realtime channel for external_suppliers in Supabase
    const channel2 = supabase
      .channel(`external_suppliers_${activeSection}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'external_suppliers' }, () => {
        fetchSuppliers()
      })
      .subscribe()

    // 3. Realtime channel for external_process_types in Supabase
    const channel3 = supabase
      .channel(`external_process_types_${activeSection}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'external_process_types' }, () => {
        fetchProcessTypes()
      })
      .subscribe()

    // 4. Dual Real-time listener for Firestore external_processes (Primary / Live Sync)
    const qProc = query(collection(db, 'external_processes'), where('section', '==', activeSection))
    const unsubFirestore = onSnapshot(qProc, (snap) => {
      const fsData = snap.docs.map(d => ({ firestoreId: d.id, ...d.data() }))
      fsData.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
      setRecords(prev => deduplicateRecords([...fsData, ...prev]))
      setLoading(false)
    }, (err) => {
      console.warn('Firestore onSnapshot external_processes note:', err.message)
    })

    return () => {
      supabase.removeChannel(channel1)
      supabase.removeChannel(channel2)
      supabase.removeChannel(channel3)
      unsubFirestore()
    }
  }, [activeSection])

  // Firestore real-time notifications listener (incluye alertas de logística para RECOLECCIÓN)
  useEffect(() => {
    if (!user) return
    const targetRoles = [canAuthorize ? 'authorizer' : 'operator']
    if (canSeeRecoleccion) targetRoles.push('logistics')
    const q = query(
      collection(db, 'external_process_notifications'),
      where('target_role', 'in', targetRoles),
      where('read', '==', false)
    )
    const unsub = onSnapshot(q, (snap) => {
      const notifs = snap.docs.map(d => ({ firestoreId: d.id, ...d.data() }))
      notifs.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      setNotifications(notifs)
    })
    return () => unsub()
  }, [user, canAuthorize, canSeeRecoleccion])



  async function fetchInitialData() {
    setLoading(true)
    await Promise.all([fetchRecords(), fetchSuppliers(), fetchProcessTypes()])
    setLoading(false)
  }

  async function fetchRecords() {
    try {
      const { data, error } = await supabase
        .from('external_processes')
        .select('*')
        .eq('section', activeSection)
        .order('created_at', { ascending: false })
      
      if (!error && data && data.length > 0) {
        setRecords(deduplicateRecords(data))
        return
      }

      // Firestore Fallback / Primary load if Supabase table is not present
      const q = query(collection(db, 'external_processes'), where('section', '==', activeSection))
      const snap = await getDocs(q)
      const fsData = snap.docs.map(d => ({ firestoreId: d.id, ...d.data() }))
      fsData.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
      setRecords(deduplicateRecords(fsData))
    } catch (e) {
      console.error('Error fetching external processes:', e)
    }
  }

  async function fetchSuppliers() {
    try {
      const { data, error } = await supabase
        .from('external_suppliers')
        .select('*')
        .eq('section', activeSection)
        .order('name', { ascending: true })

      if (!error && data && data.length > 0) {
        setSuppliers(data)
        return
      }

      // Firestore Fallback
      const q = query(collection(db, 'external_suppliers'), where('section', '==', activeSection))
      const snap = await getDocs(q)
      const fsData = snap.docs.map(d => ({ firestoreId: d.id, ...d.data() }))
      fsData.sort((a, b) => (a.name || '').localeCompare(b.name || ''))
      setSuppliers(fsData)
    } catch (e) {
      console.error('Error fetching suppliers:', e)
    }
  }

  async function fetchProcessTypes() {
    try {
      const { data, error } = await supabase
        .from('external_process_types')
        .select('*')
        .eq('section', activeSection)
        .order('name', { ascending: true })

      if (!error && data && data.length > 0) {
        setProcessTypes(data)
        return
      }

      // Firestore Fallback
      const q = query(collection(db, 'external_process_types'), where('section', '==', activeSection))
      const snap = await getDocs(q)
      const fsData = snap.docs.map(d => ({ firestoreId: d.id, ...d.data() }))
      fsData.sort((a, b) => (a.name || '').localeCompare(b.name || ''))
      setProcessTypes(fsData)
    } catch (e) {
      console.error('Error fetching process types:', e)
    }
  }

  // Handle section change with strict permission validation
  const handleSwitchSection = (targetSection) => {
    if (targetSection === 'ARREGLOS' && !canSeeArreglos) {
      setFormMessage({ type: 'error', text: '⛔ ACCESO RESTRINGIDO: No tienes permiso para acceder a Arreglos.' })
      return
    }
    if (targetSection === 'SERIGRAFIA' && !canSeeSerigrafia) {
      setFormMessage({ type: 'error', text: '⛔ ACCESO RESTRINGIDO: No tienes permiso para acceder a Serigrafía.' })
      return
    }
    if (targetSection === 'BORDADO' && !canSeeBordado) {
      setFormMessage({ type: 'error', text: '⛔ ACCESO RESTRINGIDO: No tienes permiso para acceder a Bordado.' })
      return
    }
    if (targetSection === 'RECOLECCION' && !canSeeRecoleccion) {
      setFormMessage({ type: 'error', text: '⛔ ACCESO RESTRINGIDO: No tienes permiso para acceder a Recolección (Compras / Logística).' })
      return
    }
    setActiveSection(targetSection)
    setMonitorStageTab('capturados')
    setShowCancelledOnly(false)
    setFilterSupplier('ALL')
    setFilterStatus('ALL')
    setAddedProcesses([])
    setTempProcessName('')
    setTempProcessPiezas('')
    setFormMessage(null)
  }

  // Add process item to temporary order process list
  const handleAddProcessToOrder = () => {
    setFormMessage(null)

    if (!tempProcessName || !tempProcessPiezas) {
      setFormMessage({ type: 'error', text: '⚠️ Seleccione el proceso a realizar e ingrese el número de piezas.' })
      return
    }

    const piezasNum = parseInt(tempProcessPiezas, 10)
    if (isNaN(piezasNum) || piezasNum <= 0) {
      setFormMessage({ type: 'error', text: '⚠️ El número de piezas debe ser mayor a cero.' })
      return
    }

    // For Serigrafía/Bordado: quote modal only shown when we have a proveedor already assigned (re-print flow or
    // direct assignment in ARREGLOS). In the authorization flow (SERIGRAFIA/BORDADO), the proveedor is
    // assigned later by the Designador, so we skip the quote modal and set cost=0 placeholder.
    const isAuthSection = activeSection === 'SERIGRAFIA' || activeSection === 'BORDADO'

    if (isAuthSection && formData.proveedor_nombre && canAuthorize) {
      // Designador is adding a process with a known supplier → show quote modal
      setPendingQuoteItem({ id: Date.now(), proceso_nombre: tempProcessName, total_piezas: piezasNum })
      setQuotePrice('')
      setShowQuoteModal(true)
      return
    }

    // Standard: lookup unit cost from catalog
    const matchedProcess = processTypes.find(p => p.name.toUpperCase() === tempProcessName.toUpperCase())
    const unitCost = matchedProcess ? parseFloat(matchedProcess.unit_cost || 0) : 0
    const totalCost = unitCost * piezasNum

    setAddedProcesses(prev => [
      ...prev,
      {
        id: Date.now(),
        proceso_nombre: tempProcessName,
        total_piezas: piezasNum,
        unit_cost: unitCost,
        total_cost: totalCost,
        manual_quote: false
      }
    ])

    setTempProcessName('')
    setTempProcessPiezas('')
  }


  // Confirm manual quote modal for Serigrafia
  const handleConfirmQuote = () => {
    if (!pendingQuoteItem) return
    const price = parseFloat(quotePrice)
    if (isNaN(price) || price < 0) {
      alert('⚠️ Ingrese un precio cotizado válido (mayor o igual a cero).')
      return
    }

    const totalCost = price * pendingQuoteItem.total_piezas

    setAddedProcesses(prev => [
      ...prev,
      {
        id: pendingQuoteItem.id,
        proceso_nombre: pendingQuoteItem.proceso_nombre,
        total_piezas: pendingQuoteItem.total_piezas,
        unit_cost: price,
        total_cost: totalCost,
        manual_quote: true
      }
    ])

    setShowQuoteModal(false)
    setPendingQuoteItem(null)
    setQuotePrice('')
    setTempProcessName('')
    setTempProcessPiezas('')
  }

  // Remove a process row from current draft order
  const handleRemoveProcessFromOrder = (id) => {
    setAddedProcesses(prev => prev.filter(p => p.id !== id))
  }

  // Connect / Test Web Serial Printer (TSC TTP-244CE 4x2 inches)
  const handleConnectPrinter = async () => {
    setPrinterMsg(null)
    try {
      const port = await connectPrinter(true)
      if (port) {
        setPrinterConnected(true)
        setPrinterMsg({ type: 'success', text: '✅ Impresora TSC conectada correctamente vía Web Serial.' })
      } else {
        setPrinterMsg({ type: 'error', text: '⚠️ No se seleccionó puerto o la impresora está ocupada por otra aplicación. Puede usar "VÍA NAVEGADOR" para imprimir.' })
      }
    } catch (err) {
      setPrinterMsg({ type: 'error', text: '❌ Error de conexión con la impresora: ' + err.message })
    }
  }

  // Trigger Printing via printer.js (TSC TSPL 4"x2")
  const triggerLabelPrint = async (record) => {
    setPrinterMsg(null)
    try {
      const recMeta = record.section === 'RECOLECCION' ? parseRecoleccionMeta(record) : null
      const res = await printLabel({
        code: record.id,
        isExternalProcess: true,
        section: record.section,
        op: record.pedido_num,
        quantity: record.total_piezas,
        cliente: record.cliente,
        proceso: record.proceso_nombre,
        proveedor: recMeta?.proveedor || record.proveedor_nombre,
        cotizacion: recMeta?.numero_cotizacion || '',
        description: `${record.section}: ${record.proceso_nombre}`,
        talla: `${record.total_piezas} PZ`,
        location: record.proveedor_nombre,
        date: formatDateDDMMYYYY(record.created_at),
        warehouse: record.warehouse,
        observaciones: record.observaciones || ''
      })

      if (res.success) {
        setPrinterConnected(true)
        setPrinterMsg({ type: 'success', text: '🖨️ Etiqueta 4"x2" enviada con éxito a la impresora.' })
      } else {
        setPrinterMsg({ type: 'warning', text: '⚠️ Impresión directa no completada: ' + res.error })
      }
      return res
    } catch (e) {
      console.log('Direct TSPL printing popup standard fallback:', e)
      setPrinterMsg({ type: 'warning', text: '⚠️ Error al enviar comando a impresora: ' + e.message })
      return { success: false, error: e.message }
    }
  }

  // Handle New Order Submission (Operator Form)
  const handleCreateOrder = async (e) => {
    e.preventDefault()
    setFormMessage(null)

    if (!canCapture) {
      setFormMessage({ type: 'error', text: '⛔ No tienes permisos para registrar nuevos pedidos de maquila.' })
      return
    }

    if (activeSection === 'SERIGRAFIA' && !canSeeSerigrafia) {
      setFormMessage({ type: 'error', text: '⛔ ACCESO RESTRINGIDO: No tienes permiso para acceder a Serigrafía.' })
      return
    }
    if (activeSection === 'BORDADO' && !canSeeBordado) {
      setFormMessage({ type: 'error', text: '⛔ ACCESO RESTRINGIDO: No tienes permiso para acceder a Bordado.' })
      return
    }
    if (activeSection === 'RECOLECCION' && !canSeeRecoleccion) {
      setFormMessage({ type: 'error', text: '⛔ ACCESO RESTRINGIDO: No tienes permiso para operar Recolección (Compras / Logística).' })
      return
    }

    const isRecoleccion = activeSection === 'RECOLECCION'
    const isAuthSection = activeSection === 'SERIGRAFIA' || activeSection === 'BORDADO'

    if (isRecoleccion) {
      if (
        !formData.pedido_num.trim() ||
        !formData.cliente.trim() ||
        !formData.proveedor_nombre.trim() ||
        !formData.numero_cotizacion.trim() ||
        !formData.observaciones.trim()
      ) {
        setFormMessage({
          type: 'error',
          text: '⚠️ Complete todos los campos obligatorios: Número de Pedido, Cliente, Proveedor, # de Cotización y Método de Pago / Observaciones.'
        })
        return
      }
    } else {
      // For auth sections, proveedor is NOT required at capture time
      if (activeSection === 'ARREGLOS' && (!formData.pedido_num || !formData.cliente || !formData.proveedor_nombre)) {
        setFormMessage({ type: 'error', text: '⚠️ Complete el número de pedido, cliente y proveedor asignado.' })
        return
      }
      if (isAuthSection && (!formData.pedido_num || !formData.cliente)) {
        setFormMessage({ type: 'error', text: '⚠️ Complete el número de pedido y el nombre del cliente.' })
        return
      }

      if (addedProcesses.length === 0) {
        setFormMessage({ type: 'error', text: '⚠️ Agregue al menos un proceso al pedido antes de guardar.' })
        return
      }
    }

    setFormSubmitting(true)

    const totalPiezasOrder = isRecoleccion ? 0 : addedProcesses.reduce((sum, item) => sum + item.total_piezas, 0)
    const totalCostOrder = isRecoleccion ? 0 : addedProcesses.reduce((sum, item) => sum + item.total_cost, 0)
    const unitCostAvg = totalPiezasOrder > 0 ? (totalCostOrder / totalPiezasOrder) : 0

    // Format process string (e.g. "Estampado (100 PZ), Cuello (50 PZ)")
    const procesoNombreSummary = isRecoleccion
      ? 'RECOLECCIÓN'
      : addedProcesses.map(p => `${p.proceso_nombre} (${p.total_piezas} PZ)`).join(', ')

    // Unique ID generation
    const prefixMap = { ARREGLOS: 'EXT-ARR', SERIGRAFIA: 'EXT-SER', BORDADO: 'EXT-BOR', RECOLECCION: 'EXT-REC' }
    const prefix = prefixMap[activeSection] || 'EXT'
    const cleanPedido = formData.pedido_num.trim().toUpperCase().replace(/\s+/g, '-')
    const uniqueId = `${prefix}-${cleanPedido}-${Math.floor(100 + Math.random() * 900)}`

    // For auth sections: initial status = PENDIENTE_ASIGNACION (supplier assigned later by Designador)
    const initialStatus = isAuthSection ? 'PENDIENTE_ASIGNACION' : 'PENDIENTE'

    const proveedorFinal = isRecoleccion
      ? `${formData.proveedor_nombre.trim()} / COT: ${formData.numero_cotizacion.trim()}`
      : (formData.proveedor_nombre || '')

    const detalleFinal = isRecoleccion
      ? JSON.stringify({
          tipo_ruta: 'COMPRA',
          proveedor: formData.proveedor_nombre.trim(),
          numero_cotizacion: formData.numero_cotizacion.trim(),
          metodo_pago: formData.observaciones.trim().substring(0, 250)
        })
      : JSON.stringify(addedProcesses)

    const newRecord = {
      id: uniqueId,
      section: activeSection,
      pedido_num: cleanPedido,
      cliente: formData.cliente.trim(),
      total_piezas: totalPiezasOrder,
      proceso_nombre: procesoNombreSummary,
      proveedor_nombre: proveedorFinal,
      unit_cost: unitCostAvg,
      total_cost: totalCostOrder,
      procesos_detalle: detalleFinal,
      observaciones: (formData.observaciones || '').trim().substring(0, 250),
      status: initialStatus,
      warehouse: activeWarehouse || 'MATRIZ',
      created_by_uid: user?.uid || '',
      created_by_name: profile?.name || user?.email || 'OPERADOR',
      created_at: new Date().toISOString()
    }

    try {
      // 1. Save to Supabase (if table exists)
      try {
        await supabase.from('external_processes').insert([newRecord])
      } catch (sbErr) {
        console.warn('Supabase insert note:', sbErr.message)
      }

      // 2. Dual Backup / Primary to Firebase Firestore
      try {
        await setDoc(doc(db, 'external_processes', newRecord.id), newRecord)
        await addDoc(collection(db, 'external_processes_history'), {
          ...newRecord,
          action: 'CREACION_ORDEN'
        })
      } catch (fbErr) {
        console.warn('Firebase history sync note:', fbErr.message)
      }

      // 3. For auth sections: fire notification to Designador (authorizer)
      if (isAuthSection) {
        try {
          await addDoc(collection(db, 'external_process_notifications'), {
            type: 'ASIGNACION_PENDIENTE',
            record_id: uniqueId,
            pedido_num: formData.pedido_num.trim(),
            cliente: formData.cliente.trim(),
            proceso_nombre: procesoNombreSummary,
            total_piezas: totalPiezasOrder,
            observaciones: (formData.observaciones || '').trim().substring(0, 250),
            section: activeSection,
            created_at: new Date().toISOString(),
            read: false,
            target_role: 'authorizer',
            created_by_uid: user?.uid || '',
            created_by_name: profile?.name || user?.email || 'OPERADOR',
            resolved_at: null
          })
        } catch (notifErr) {
          console.warn('Notification creation note:', notifErr.message)
        }
        setFormMessage({ type: 'success', text: `✅ Orden ${uniqueId} registrada. 🔔 Notificación enviada al Designador para asignación de proveedor.` })
      } else {
        // ARREGLOS: immediate print flow
        setFormMessage({ type: 'success', text: `✅ Orden ${uniqueId} registrada exitosamente.` })
        // Trigger box-count print modal
        setPendingPrintRecord(newRecord)
        setBoxCount(1)
        setShowBoxModal(true)
      }

      // Update local state ONLY ONCE (Deduplicated)
      setRecords(prev => deduplicateRecords([newRecord, ...prev]))

      // Reset form
      setFormData({ pedido_num: '', cliente: '', proveedor_nombre: '', numero_cotizacion: '', observaciones: '' })
      setAddedProcesses([])
      setTempProcessName('')
      setTempProcessPiezas('')
    } catch (err) {
      console.error('Error creating order:', err)
      setFormMessage({ type: 'error', text: '❌ Error al guardar la orden: ' + err.message })
    } finally {
      setFormSubmitting(false)
    }
  }


  // Programar Ruta / Alerta de Logística desde ARREGLOS, SERIGRAFÍA o BORDADO
  const handleOpenLogisticsModal = (record) => {
    if (!record || record.status === 'CANCELADO') return
    setLogisticsSourceRecord(record)
    setLogisticsRouteType(record.status === 'ENTREGADO_PROVEEDOR' ? 'RECOLECCION' : 'ENTREGA')
    setLogisticsSupplier(record.proveedor_nombre || '')
    setLogisticsNotes(record.observaciones || '')
    setLogisticsCreatedRoute(null)
    setShowLogisticsModal(true)
  }

  const handleCreateLogisticsRoute = async () => {
    if (!logisticsSourceRecord) return
    if (!logisticsSupplier.trim()) {
      alert('⚠️ Ingrese o confirme el proveedor para programar la ruta de logística.')
      return
    }

    setLogisticsSaving(true)
    const nowIso = new Date().toISOString()
    const cleanPedido = String(logisticsSourceRecord.pedido_num || '').trim().toUpperCase().replace(/\s+/g, '-')
    const routeId = `EXT-REC-${cleanPedido}-${Math.floor(100 + Math.random() * 900)}`
    const routeLabel = logisticsRouteType === 'ENTREGA' ? 'ENTREGA A PROVEEDOR' : 'RECOLECCIÓN CON PROVEEDOR'
    const originLabel = SECTION_LABELS[logisticsSourceRecord.section] || logisticsSourceRecord.section
    const createdByName = profile?.name || user?.email || 'OPERADOR'

    const routeRecord = {
      id: routeId,
      section: 'RECOLECCION',
      pedido_num: cleanPedido,
      cliente: logisticsSourceRecord.cliente,
      total_piezas: logisticsSourceRecord.total_piezas || 0,
      proceso_nombre: `${routeLabel} (${originLabel})`,
      proveedor_nombre: `${logisticsSupplier.trim()} / RUTA ${logisticsRouteType} (${originLabel})`,
      unit_cost: 0,
      total_cost: 0,
      procesos_detalle: JSON.stringify({
        tipo_ruta: logisticsRouteType,
        origen_seccion: logisticsSourceRecord.section,
        origen_record_id: logisticsSourceRecord.id,
        origen_proceso: logisticsSourceRecord.proceso_nombre,
        proveedor: logisticsSupplier.trim(),
        numero_cotizacion: `REF ${originLabel}`,
        metodo_pago: (logisticsNotes || '').trim().substring(0, 250)
      }),
      observaciones: (logisticsNotes || `${routeLabel} DE ${originLabel}: ${logisticsSourceRecord.proceso_nombre}`).trim().substring(0, 250),
      status: 'PENDIENTE',
      warehouse: activeWarehouse || logisticsSourceRecord.warehouse || 'MATRIZ',
      created_by_uid: user?.uid || '',
      created_by_name: createdByName,
      created_at: nowIso
    }

    try {
      try {
        await supabase.from('external_processes').insert([routeRecord])
      } catch (sbErr) {
        console.warn('Supabase logistics route insert note:', sbErr.message)
      }

      try {
        await setDoc(doc(db, 'external_processes', routeRecord.id), routeRecord)
        await addDoc(collection(db, 'external_processes_history'), {
          ...routeRecord,
          action: 'PROGRAMACION_RUTA_LOGISTICA'
        })
        await addDoc(collection(db, 'external_process_notifications'), {
          type: 'ALERTA_LOGISTICA',
          route_type: logisticsRouteType,
          origin_section: logisticsSourceRecord.section,
          origin_record_id: logisticsSourceRecord.id,
          record_id: routeRecord.id,
          pedido_num: routeRecord.pedido_num,
          cliente: routeRecord.cliente,
          proceso_nombre: routeRecord.proceso_nombre,
          total_piezas: routeRecord.total_piezas,
          proveedor_nombre: routeRecord.proveedor_nombre,
          observaciones: routeRecord.observaciones,
          section: 'RECOLECCION',
          created_at: nowIso,
          read: false,
          target_role: 'logistics',
          created_by_uid: user?.uid || '',
          created_by_name: createdByName,
          resolved_at: null
        })
      } catch (fbErr) {
        console.warn('Firestore logistics route sync note:', fbErr.message)
      }

      setLogisticsCreatedRoute(routeRecord)
    } catch (err) {
      alert('❌ Error al programar ruta de logística: ' + err.message)
    } finally {
      setLogisticsSaving(false)
    }
  }


  // Sequential QR Scan Logic con validación ESTRICTA de código QR completo y cero duplicidad
  const handleQRScan = async (e, directCode = null) => {
    if (e) e.preventDefault()
    const inputCode = directCode || scanCode
    if (!inputCode || !inputCode.trim()) {
      refocusScanner()
      return
    }

    if (!canMonitor && !canCapture) {
      setScanFeedback({ type: 'error', text: '⛔ No tienes permisos para escanear y actualizar pedidos.' })
      playBeep('error')
      refocusScanner()
      return
    }

    const { raw, isValidFullQR, normalizedId } = normalizeScannedCode(inputCode)
    setScanCode('')
    setScanFeedback(null)

    // VALIDACIÓN ESTRICTA: Prohibido procesar solo con # de pedido o códigos incompletos
    if (!isValidFullQR) {
      setScanFeedback({
        type: 'error',
        text: `⛔ CÓDIGO QR INCOMPLETO O INVÁLIDO ("${raw}"): Debe escanear o ingresar el código QR completo de la etiqueta (ej. EXT-ARR-30474-302, EXT-SER-..., EXT-BOR-... o EXT-REC-...). No se permite procesar solo con el # de pedido.`
      })
      playBeep('error')
      refocusScanner()
      return
    }

    try {
      // 1. Buscar en memoria local EXCLUSIVAMENTE por ID exacto del QR completo
      let targetRecord = records.find(r => r && String(r.id || '').toUpperCase() === normalizedId)

      // 2. Si no está en la sección actual, consultar Supabase / Firestore EXCLUSIVAMENTE por ID exacto
      if (!targetRecord) {
        try {
          const { data: sbMatches } = await supabase
            .from('external_processes')
            .select('*')
            .eq('id', normalizedId)
            .limit(1)

          if (sbMatches && sbMatches.length > 0) {
            targetRecord = sbMatches[0]
          } else {
            const qId = query(collection(db, 'external_processes'), where('id', '==', normalizedId))
            const snapId = await getDocs(qId)
            if (!snapId.empty) {
              targetRecord = { firestoreId: snapId.docs[0].id, ...snapId.docs[0].data() }
            }
          }
        } catch (fetchErr) {
          console.warn('Cross-section exact QR lookup note:', fetchErr)
        }
      }

      if (!targetRecord) {
        setScanFeedback({
          type: 'error',
          text: `❌ No se encontró ninguna orden registrada con el código QR exacto: "${normalizedId}"`
        })
        playBeep('error')
        return
      }

      // Auto-switch de sección si la etiqueta pertenece a otro submódulo (ARREGLOS / SERIGRAFÍA / BORDADO / RECOLECCIÓN)
      if (targetRecord.section && targetRecord.section !== activeSection) {
        setActiveSection(targetRecord.section)
      }

      const currentUserName = profile?.name || user?.email || 'USUARIO ALMACÉN'
      const nowIso = new Date().toISOString()

      if (targetRecord.status === 'CANCELADO') {
        setScanFeedback({
          type: 'error',
          text: `🚫 [CANCELADO] El pedido #${targetRecord.pedido_num} (${targetRecord.id}) está CANCELADO: "${targetRecord.motivo_cancelacion || 'Sin motivo especificado'}"`
        })
        playBeep('error')
        return
      }

      if (targetRecord.status === 'PENDIENTE_ASIGNACION') {
        setScanFeedback({
          type: 'info',
          text: `⏳ [PENDIENTE ASIGNACIÓN] El pedido #${targetRecord.pedido_num} (${targetRecord.id}) requiere asignación de proveedor/costo por el Designador antes de registrar salida.`
        })
        playBeep('error')
        return
      }

      if (targetRecord.status === 'PENDIENTE') {
        // ─── 1ER ESCANEO: SALIDA A PROVEEDOR / SALIDA A RECOLECCIÓN ───
        const updates = {
          status: 'ENTREGADO_PROVEEDOR',
          fecha_salida: nowIso,
          user_salida: currentUserName
        }

        try {
          await supabase.from('external_processes').update(updates).eq('id', targetRecord.id)
        } catch (e) {}

        try {
          await setDoc(doc(db, 'external_processes', targetRecord.id), updates, { merge: true })
          await addDoc(collection(db, 'external_processes_history'), {
            id: targetRecord.id,
            pedido_num: targetRecord.pedido_num,
            section: targetRecord.section,
            status: 'ENTREGADO_PROVEEDOR',
            user_salida: currentUserName,
            fecha_salida: nowIso,
            action: '1ER_ESCANEO_SALIDA'
          })
        } catch (fbErr) {
          console.warn('Firebase scan sync note:', fbErr.message)
        }

        setRecords(prev => {
          const index = prev.findIndex(r => r.id === targetRecord.id)
          if (index >= 0) {
            const next = [...prev]
            next[index] = { ...next[index], ...updates }
            return next
          }
          if (targetRecord.section === activeSection) {
            return [{ ...targetRecord, ...updates }, ...prev]
          }
          return prev
        })

        // Cambiar automáticamente a la sub-pestaña "En tránsito / Salida (1er Scan)"
        setShowCancelledOnly(false)
        setMonitorStageTab('en_transito')

        const reactionMs = calculateBusinessMs(targetRecord.created_at, nowIso)
        const reactionStr = reactionMs !== null ? ` · Tiempo hábil a salida: ${formatBusinessDuration(reactionMs)}` : ''

        playBeep('success')
        setScanFeedback({
          type: 'success',
          text: targetRecord.section === 'RECOLECCION'
            ? `🚚 [1er Escaneo - SALIDA A RECOLECCIÓN] ${targetRecord.id} · Pedido #${targetRecord.pedido_num} (${targetRecord.cliente}) en ruta por ${currentUserName}${reactionStr}`
            : `🚚 [1er Escaneo - SALIDA] ${targetRecord.id} · Pedido #${targetRecord.pedido_num} (${targetRecord.cliente}) cambiado a "ENTREGADO AL PROVEEDOR"${reactionStr}`
        })
      } else if (targetRecord.status === 'ENTREGADO_PROVEEDOR') {
        // ─── 2DO ESCANEO: RECEPCIÓN DE MERCANCÍA EN ALMACÉN ───
        const updates = {
          status: 'RECIBIDO',
          fecha_recepcion: nowIso,
          user_recepcion: currentUserName
        }

        try {
          await supabase.from('external_processes').update(updates).eq('id', targetRecord.id)
        } catch (e) {}

        try {
          await setDoc(doc(db, 'external_processes', targetRecord.id), updates, { merge: true })
          await addDoc(collection(db, 'external_processes_history'), {
            id: targetRecord.id,
            pedido_num: targetRecord.pedido_num,
            section: targetRecord.section,
            status: 'RECIBIDO',
            user_recepcion: currentUserName,
            fecha_recepcion: nowIso,
            action: '2DO_ESCANEO_RECEPCION'
          })
        } catch (fbErr) {
          console.warn('Firebase scan sync note:', fbErr.message)
        }

        setRecords(prev => {
          const index = prev.findIndex(r => r.id === targetRecord.id)
          if (index >= 0) {
            const next = [...prev]
            next[index] = { ...next[index], ...updates }
            return next
          }
          if (targetRecord.section === activeSection) {
            return [{ ...targetRecord, ...updates }, ...prev]
          }
          return prev
        })

        // Cambiar automáticamente a la sub-pestaña "Recepción (2do Scan - Completados)"
        setShowCancelledOnly(false)
        setMonitorStageTab('recepcion')

        const totalCycleMs = calculateBusinessMs(targetRecord.created_at, nowIso)
        const transitMs = calculateBusinessMs(targetRecord.fecha_salida, nowIso)
        const transitStr = totalCycleMs !== null
          ? ` · Ciclo hábil total: ${formatBusinessDuration(totalCycleMs)}${transitMs !== null ? ` (en ruta: ${formatBusinessDuration(transitMs)})` : ''}`
          : ''

        playBeep('success')
        setScanFeedback({
          type: 'success',
          text: `✅ [2do Escaneo - RECEPCIÓN] ${targetRecord.id} · Pedido #${targetRecord.pedido_num} recibido en almacén por ${currentUserName}${transitStr}`
        })
      } else if (targetRecord.status === 'RECIBIDO') {
        setShowCancelledOnly(false)
        setMonitorStageTab('recepcion')
        playBeep('error')
        setScanFeedback({
          type: 'info',
          text: `ℹ️ La orden ${targetRecord.id} (#${targetRecord.pedido_num}) ya completó su recepción en almacén por ${targetRecord.user_recepcion || 'usuario'}.`
        })
      }
    } finally {
      refocusScanner()
    }
  }

  // Catalog Management Handlers (Supabase + Dual Backup Firestore)
  const handleAddProcess = async () => {
    if (!newProcessName.trim()) return
    setCatalogMsg(null)
    const costVal = canSeeCosts ? (parseFloat(newProcessCost) || 0) : 0
    const newType = {
      section: activeSection,
      name: newProcessName.trim(),
      unit_cost: costVal,
      created_at: new Date().toISOString()
    }

    let savedItem = null
    // 1. Try Supabase
    try {
      const { data, error } = await supabase.from('external_process_types').insert([newType]).select()
      if (!error && data && data.length > 0) {
        savedItem = data[0]
      }
    } catch (e) {}

    // 2. Dual Backup to Firestore
    try {
      const docRef = await addDoc(collection(db, 'external_process_types'), newType)
      if (!savedItem) {
        savedItem = { id: docRef.id, firestoreId: docRef.id, ...newType }
      }
    } catch (fbErr) {
      console.warn('Firestore process type sync note:', fbErr)
    }

    if (savedItem) {
      setProcessTypes(prev => [...prev, savedItem])
      setCatalogMsg({ type: 'success', text: `✅ Proceso "${newType.name}" guardado correctamente.` })
    } else {
      setCatalogMsg({ type: 'error', text: '❌ Error al guardar proceso.' })
    }

    setNewProcessName('')
    setNewProcessCost('')
  }

  const handleDeleteProcess = async (item) => {
    const id = typeof item === 'object' ? item.id : item
    const fsId = typeof item === 'object' ? item.firestoreId : item
    try { if (id) await supabase.from('external_process_types').delete().eq('id', id) } catch (e) {}
    try { if (fsId) await deleteDoc(doc(db, 'external_process_types', fsId)) } catch (e) {}
    setProcessTypes(prev => prev.filter(p => p.id !== id && p.firestoreId !== fsId))
  }

  const handleAddSupplier = async () => {
    if (!newSupplierName.trim()) return
    setCatalogMsg(null)
    const newSup = {
      section: activeSection,
      name: newSupplierName.trim(),
      contact_info: newSupplierContact.trim(),
      created_at: new Date().toISOString()
    }

    let savedSup = null
    // 1. Try Supabase
    try {
      const { data, error } = await supabase.from('external_suppliers').insert([newSup]).select()
      if (!error && data && data.length > 0) {
        savedSup = data[0]
      }
    } catch (e) {}

    // 2. Dual Backup to Firestore
    try {
      const docRef = await addDoc(collection(db, 'external_suppliers'), newSup)
      if (!savedSup) {
        savedSup = { id: docRef.id, firestoreId: docRef.id, ...newSup }
      }
    } catch (fbErr) {
      console.warn('Firestore supplier sync note:', fbErr)
    }

    if (savedSup) {
      setSuppliers(prev => [...prev, savedSup])
      setCatalogMsg({ type: 'success', text: `✅ Proveedor "${newSup.name}" guardado correctamente.` })
    } else {
      setCatalogMsg({ type: 'error', text: '❌ Error al guardar proveedor.' })
    }

    setNewSupplierName('')
    setNewSupplierContact('')
  }

  const handleDeleteSupplier = async (item) => {
    const id = typeof item === 'object' ? item.id : item
    const fsId = typeof item === 'object' ? item.firestoreId : item
    try { if (id) await supabase.from('external_suppliers').delete().eq('id', id) } catch (e) {}
    try { if (fsId) await deleteDoc(doc(db, 'external_suppliers', fsId)) } catch (e) {}
    setSuppliers(prev => prev.filter(s => s.id !== id && s.firestoreId !== fsId))
  }

  // ── Authorization Handler: Designador assigns supplier + cost ──
  const handleAssignAuthorization = async () => {
    if (!selectedNotification || !assignProveedor) {
      alert('⚠️ Seleccione un proveedor para continuar.')
      return
    }
    const costoPrenda = parseFloat(assignCostoPorPrenda) || 0
    const totalPiezas = selectedNotification.total_piezas || 0
    const totalCosto = costoPrenda * totalPiezas

    setAssignSaving(true)
    try {
      const updates = {
        proveedor_nombre: assignProveedor,
        unit_cost: costoPrenda,
        total_cost: totalCosto,
        status: 'PENDIENTE',
        assigned_by: profile?.name || user?.email,
        assigned_at: new Date().toISOString()
      }
      
      // 1. Update Supabase
      try {
        await supabase.from('external_processes').update(updates).eq('id', selectedNotification.record_id)
      } catch (e) {}

      // 2. Update Firestore
      try {
        await setDoc(doc(db, 'external_processes', selectedNotification.record_id), updates, { merge: true })
      } catch (e) {}

      // 3. Mark authorizer notification as read
      await updateDoc(doc(db, 'external_process_notifications', selectedNotification.firestoreId), {
        read: true,
        resolved_at: new Date().toISOString()
      })

      // 4. Fire notification to Operator (LISTO_PARA_IMPRIMIR)
      await addDoc(collection(db, 'external_process_notifications'), {
        type: 'LISTO_PARA_IMPRIMIR',
        record_id: selectedNotification.record_id,
        pedido_num: selectedNotification.pedido_num,
        cliente: selectedNotification.cliente,
        proceso_nombre: selectedNotification.proceso_nombre,
        total_piezas: totalPiezas,
        proveedor_nombre: assignProveedor,
        costo_por_prenda: costoPrenda,
        total_costo: totalCosto,
        section: selectedNotification.section,
        created_at: new Date().toISOString(),
        read: false,
        target_role: 'operator',
        assigned_by: profile?.name || user?.email,
        created_by_uid: selectedNotification.created_by_uid,
        resolved_at: null
      })

      // 5. Update local records
      setRecords(prev => prev.map(r =>
        r.id === selectedNotification.record_id ? { ...r, ...updates } : r
      ))

      setShowAssignModal(false)
      setSelectedNotification(null)
      setAssignProveedor('')
      setAssignCostoPorPrenda('')
    } catch (err) {
      alert('❌ Error al guardar asignación: ' + err.message)
    } finally {
      setAssignSaving(false)
    }
  }

  // ── Printer Click Handler with Authorization & Box Modal Validation ──
  const handlePrinterClick = (record) => {
    if (!record) return

    if (record.status === 'CANCELADO') {
      alert('⚠️ IMPRESIÓN RESTRINGIDA: Este pedido se encuentra CANCELADO y no se pueden generar etiquetas.')
      return
    }

    // Regla de negocio: No permitir imprimir ni mostrar el pop-up de cajas si el autorizador no ha asignado proveedor y costo
    if (record.status === 'PENDIENTE_ASIGNACION' || !record.proveedor_nombre || record.proveedor_nombre.trim() === '') {
      alert('⚠️ IMPRESIÓN RESTRINGIDA: No se puede imprimir la etiqueta debido a que el usuario autorizador (Designador) aún no ha asignado un proveedor y su respectivo costo a este pedido.')
      return
    }

    // Mostrar inmediatamente el pop-up preguntando "¿Cuántas cajas son?"
    setPendingPrintRecord(record)
    setBoxCount(1)
    setShowBoxModal(true)
  }

  // ── Mandatory Cancellation Handlers ──
  const handleOpenCancelModal = (record) => {
    setPendingCancelRecord(record)
    setCancelReason('')
    setCancelError(null)
    setShowCancelModal(true)
  }

  const handleConfirmCancel = async () => {
    if (!pendingCancelRecord) return

    if (!cancelReason.trim()) {
      setCancelError('⚠️ El motivo de cancelación es ESTRICTAMENTE OBLIGATORIO.')
      return
    }

    setCancelSubmitting(true)
    setCancelError(null)

    const nowIso = new Date().toISOString()
    const cancelledByName = profile?.name || user?.email || 'USUARIO ALMACÉN'

    const updates = {
      status: 'CANCELADO',
      motivo_cancelacion: cancelReason.trim(),
      cancelled_by: cancelledByName,
      cancelled_at: nowIso
    }

    try {
      // 1. Update Supabase
      try {
        await supabase.from('external_processes').update(updates).eq('id', pendingCancelRecord.id)
      } catch (sbErr) {
        console.warn('Supabase cancel update note:', sbErr.message)
      }

      // 2. Update Firestore & add history entry
      try {
        await setDoc(doc(db, 'external_processes', pendingCancelRecord.id), updates, { merge: true })
        await addDoc(collection(db, 'external_processes_history'), {
          id: pendingCancelRecord.id,
          pedido_num: pendingCancelRecord.pedido_num,
          section: pendingCancelRecord.section,
          status: 'CANCELADO',
          motivo_cancelacion: cancelReason.trim(),
          cancelled_by: cancelledByName,
          cancelled_at: nowIso,
          action: 'CANCELACION_ORDEN'
        })
      } catch (fbErr) {
        console.warn('Firestore cancel sync note:', fbErr.message)
      }

      // 3. Update local state
      setRecords(prev => prev.map(r => r.id === pendingCancelRecord.id ? { ...r, ...updates } : r))

      // 4. Close modal
      setShowCancelModal(false)
      setPendingCancelRecord(null)
      setCancelReason('')
    } catch (err) {
      console.error('Error cancelling order:', err)
      setCancelError('❌ Error al procesar la cancelación: ' + err.message)
    } finally {
      setCancelSubmitting(false)
    }
  }

  // ── Box-count print handler ──
  const handleConfirmBoxPrint = async () => {
    if (!pendingPrintRecord) return
    const n = parseInt(boxCount, 10) || 1
    setShowBoxModal(false)
    setBoxPrintProgress(0)
    if (n === 1) {
      // Single box: use standard printLabel
      setSelectedLabelRecord(pendingPrintRecord)
      await triggerLabelPrint(pendingPrintRecord)
    } else {
      // Multi-box: use printLabelMultiBox
      const recMeta = pendingPrintRecord.section === 'RECOLECCION' ? parseRecoleccionMeta(pendingPrintRecord) : null
      const printData = {
        code: pendingPrintRecord.id,
        isExternalProcess: true,
        section: pendingPrintRecord.section,
        op: pendingPrintRecord.pedido_num,
        quantity: pendingPrintRecord.total_piezas,
        cliente: pendingPrintRecord.cliente,
        proceso: pendingPrintRecord.proceso_nombre,
        proveedor: recMeta?.proveedor || pendingPrintRecord.proveedor_nombre,
        cotizacion: recMeta?.numero_cotizacion || '',
        date: formatDateDDMMYYYY(pendingPrintRecord.created_at),
        observaciones: pendingPrintRecord.observaciones || ''
      }
      const res = await printLabelMultiBox(printData, n, (pct) => setBoxPrintProgress(pct))
      if (res.success) {
        setPrinterMsg({ type: 'success', text: `🖨️ ${n} etiquetas impresas (Caja 1 de ${n} ... Caja ${n} de ${n}).` })
      } else {
        // Fallback: open label preview for browser print
        setSelectedLabelRecord(pendingPrintRecord)
        setPrinterMsg({ type: 'warning', text: '⚠️ Impresión directa no completada: ' + res.error })
      }
      setBoxPrintProgress(null)
    }
    setPendingPrintRecord(null)
  }

  // Billing & Reconciliation Report Export (Excel & CSV)
  const exportReconciliationReport = (format = 'excel') => {
    if (!canSeeReports) {
      alert('⛔ No tienes permisos asignados para descargar reportes de conciliación.')
      return
    }

    // AJUSTE: El detalle del reporte incluye TODOS los registros (incluyendo CANCELADOS) para trazabilidad completa
    const reportData = filteredRecords.map(r => {
      const row = {
        'SECCIÓN': r.section,
        'PEDIDO #': r.pedido_num,
        'CLIENTE': r.cliente,
        'PROVEEDOR': r.proveedor_nombre,
        'PROCESO(S)': r.proceso_nombre,
        'PIEZAS TOTALES': r.total_piezas,
        'ESTATUS': r.status === 'ENTREGADO_PROVEEDOR' ? 'ENTREGADO AL PROVEEDOR' : r.status,
        'FECHA REGISTRO': r.created_at ? new Date(r.created_at).toLocaleString() : '—',
        'FECHA SALIDA (1er Escaneo)': r.fecha_salida ? new Date(r.fecha_salida).toLocaleString() : 'PENDIENTE',
        'FECHA RECEPCIÓN (2do Escaneo)': r.fecha_recepcion ? new Date(r.fecha_recepcion).toLocaleString() : 'PENDIENTE',
        'USUARIO RECEPCIÓN': r.user_recepcion || '—',
        'MOTIVO CANCELACIÓN': r.motivo_cancelacion || '—',
        'CANCELADO POR': r.cancelled_by || '—',
        'FECHA CANCELACIÓN': r.cancelled_at ? new Date(r.cancelled_at).toLocaleString() : '—',
      }

      if (canSeeCosts) {
        row['COSTO UNITARIO PROM ($)'] = r.unit_cost || 0
        // AJUSTE: Los registros CANCELADOS se muestran con $0 en el facturable para que el total del Excel sea correcto
        row['TOTAL FACTURABLE ($)'] = r.status === 'CANCELADO' ? 0 : (r.total_cost || 0)
        row['COSTO ORIGINAL ($)'] = r.total_cost || 0
      }

      return row
    })

    if (reportData.length === 0) {
      alert('No hay datos disponibles para exportar con los filtros actuales.')
      return
    }

    if (format === 'excel') {
      const worksheet = XLSX.utils.json_to_sheet(reportData)
      const workbook = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(workbook, worksheet, `Conciliación_${activeSection}`)

      if (canSeeCosts) {
        // AJUSTE: El resumen por proveedor excluye CANCELADOS del total monetario
        const summaryBySupplier = {}
        filteredRecords.forEach(r => {
          const sup = r.proveedor_nombre || '(SIN ASIGNAR)'
          if (!summaryBySupplier[sup]) {
            summaryBySupplier[sup] = { 'PROVEEDOR': sup, 'PEDIDOS TOTALES': 0, 'PEDIDOS CANCELADOS': 0, 'TOTAL PIEZAS': 0, 'MONTO FACTURABLE ($)': 0 }
          }
          summaryBySupplier[sup]['PEDIDOS TOTALES'] += 1
          if (r.status === 'CANCELADO') {
            summaryBySupplier[sup]['PEDIDOS CANCELADOS'] += 1
          } else {
            summaryBySupplier[sup]['TOTAL PIEZAS'] += r.total_piezas || 0
            summaryBySupplier[sup]['MONTO FACTURABLE ($)'] += r.total_cost || 0
          }
        })

        const summarySheet = XLSX.utils.json_to_sheet(Object.values(summaryBySupplier))
        XLSX.utils.book_append_sheet(workbook, summarySheet, 'Resumen por Proveedor')
      }

      XLSX.writeFile(workbook, `Reporte_Conciliacion_Maquila_${activeSection}_${new Date().toISOString().slice(0,10)}.xlsx`)
    } else {
      const worksheet = XLSX.utils.json_to_sheet(reportData)
      const csvOutput = XLSX.utils.sheet_to_csv(worksheet)
      const blob = new Blob([csvOutput], { type: 'text/csv;charset=utf-8;' })
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.setAttribute('download', `Reporte_Conciliacion_${activeSection}_${new Date().toISOString().slice(0,10)}.csv`)
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
    }
  }

  // Filtered records (base para KPIs, sub-pestañas y exportación de auditoría)
  const filteredRecords = records.filter(r => {
    const q = searchTerm.toLowerCase()
    const matchesSearch =
      String(r.pedido_num || '').toLowerCase().includes(q) ||
      String(r.cliente || '').toLowerCase().includes(q) ||
      String(r.proveedor_nombre || '').toLowerCase().includes(q) ||
      String(r.proceso_nombre || '').toLowerCase().includes(q) ||
      String(r.observaciones || '').toLowerCase().includes(q) ||
      String(r.id || '').toLowerCase().includes(q)

    const matchesSupplier = filterSupplier === 'ALL' || r.proveedor_nombre === filterSupplier
    const matchesStatus = filterStatus === 'ALL' || r.status === filterStatus

    return matchesSearch && matchesSupplier && matchesStatus
  })

  // Sub-pestañas de etapa dentro de "2. MONITOR DE SEGUIMIENTO" (aplica a los 4 submódulos)
  const capturadosRecords = filteredRecords.filter(r => r.status === 'PENDIENTE' || r.status === 'PENDIENTE_ASIGNACION')
  const enTransitoRecords = filteredRecords.filter(r => r.status === 'ENTREGADO_PROVEEDOR')
  const recepcionRecords = filteredRecords.filter(r => r.status === 'RECIBIDO')
  const cancelledRecords = filteredRecords.filter(r => r.status === 'CANCELADO')

  const displayedStageRecords = showCancelledOnly
    ? cancelledRecords
    : monitorStageTab === 'capturados'
      ? capturadosRecords
      : monitorStageTab === 'en_transito'
        ? enTransitoRecords
        : recepcionRecords

  // Regla SLA dinámica en días hábiles (L-V) para el submódulo activo
  const activeSlaConfig = getSectionSlaConfig(activeSection)
  const activeSlaMaxMs = activeSlaConfig.maxBusinessDays * ONE_BUSINESS_DAY_MS

  // Contadores de rezago en días hábiles (L-V) exclusivos del submódulo activo
  // Hito 1 (Sin 1er Scan): Captura/Impresión -> Hoy
  const overdueNoFirstScanCount = capturadosRecords.filter(r => {
    const ms = calculateBusinessMs(r.created_at, nowTick)
    return ms !== null && ms > activeSlaMaxMs
  }).length

  // Hito 2 (Con 1er Scan, sin 2do Scan): Acumulado Captura/Impresión -> Hoy contra el SLA máximo hábil
  const overdueNoSecondScanCount = enTransitoRecords.filter(r => {
    const ms = calculateBusinessMs(r.created_at || r.fecha_salida, nowTick)
    return ms !== null && ms > activeSlaMaxMs
  }).length

  // Summary Metrics (Excluyendo órdenes canceladas para que los KPIs reflejen solo pedidos activos/completados)
  const activeFilteredRecords = filteredRecords.filter(r => r.status !== 'CANCELADO')
  const totalOrdersCount = activeFilteredRecords.length
  const totalPiecesCount = activeFilteredRecords.reduce((acc, curr) => acc + (curr.total_piezas || 0), 0)
  const totalCostSum = activeFilteredRecords.reduce((acc, curr) => acc + (curr.total_cost || 0), 0)

  // Métricas promedio de tiempo de reacción en días hábiles (L-V)
  const firstScanDurations = activeFilteredRecords
    .filter(r => r.created_at && r.fecha_salida)
    .map(r => calculateBusinessMs(r.created_at, r.fecha_salida))
    .filter(ms => ms !== null && ms >= 0)
  const avgFirstScanMs = firstScanDurations.length > 0
    ? firstScanDurations.reduce((a, b) => a + b, 0) / firstScanDurations.length
    : null

  const totalCycleDurations = activeFilteredRecords
    .filter(r => r.created_at && r.fecha_recepcion)
    .map(r => calculateBusinessMs(r.created_at, r.fecha_recepcion))
    .filter(ms => ms !== null && ms >= 0)
  const avgTotalCycleMs = totalCycleDurations.length > 0
    ? totalCycleDurations.reduce((a, b) => a + b, 0) / totalCycleDurations.length
    : null

  // Lista única de proveedores en filtro (incluye catálogo + proveedores presentes en registros de RECOLECCIÓN)
  const uniqueFilterSuppliers = Array.from(new Set([
    ...suppliers.map(s => s.name),
    ...records.map(r => r.proveedor_nombre).filter(Boolean)
  ])).sort((a, b) => a.localeCompare(b))

  // Render Full Restricted Access Banner if user has neither capture nor monitor access
  if (!canCapture && !canMonitor) {
    return (
      <div style={{ padding: '3rem', textAlign: 'center', background: 'rgba(15,23,42,0.8)', borderRadius: '1.5rem', border: '1px solid rgba(239,68,68,0.2)', color: 'white' }}>
        <Lock size={48} color="#ef4444" style={{ marginBottom: '1rem' }} />
        <h2 style={{ fontSize: '1.5rem', fontWeight: 1000, color: '#ef4444', textTransform: 'uppercase' }}>ACCESO RESTRINGIDO</h2>
        <p style={{ color: '#94a3b8', fontSize: '0.9rem', marginTop: '0.5rem', maxWidth: '500px', margin: '0.5rem auto' }}>
          No tienes permisos asignados para acceder al módulo de Procesos Externos. Contacte a un Usuario Master o Administrador.
        </p>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem', minHeight: '100%' }}>
      
      {/* Header Bar */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#EF4444', marginBottom: '0.25rem' }}>
            <span style={{ fontSize: '0.75rem', fontWeight: 1000, textTransform: 'uppercase', letterSpacing: '0.25em' }}>
              CONTROL DE MAQUILA EXTERNA
            </span>
          </div>
          <h1 style={{ fontSize: '2.25rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', letterSpacing: '-0.02em' }}>
            CONTROL DE <span style={{ color: '#EF4444' }}>PROCESOS EXTERNOS</span>
          </h1>
        </div>

        {/* Section Tabs Switcher & Printer Connect Button */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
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
            <Printer size={16} /> {printerConnected ? 'IMPRESORA LISTA (4"x2")' : 'CONECTAR IMPRESORA TSC'}
          </button>

          {/* Section Switcher (ARREGLOS | SERIGRAFÍA | BORDADO | RECOLECCIÓN) */}
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', background: 'rgba(255,255,255,0.03)', padding: '0.35rem', borderRadius: '1.25rem', border: '1px solid rgba(255,255,255,0.05)' }}>
            <button
              onClick={() => handleSwitchSection('ARREGLOS')}
              style={{
                padding: '0.65rem 1.35rem',
                borderRadius: '1rem',
                background: activeSection === 'ARREGLOS' ? 'linear-gradient(135deg,#ef4444,#b91c1c)' : 'transparent',
                color: activeSection === 'ARREGLOS' ? 'white' : '#64748B',
                border: 'none', fontWeight: 1000, fontSize: '0.82rem', textTransform: 'uppercase',
                cursor: 'pointer', transition: 'all 0.2s',
                boxShadow: activeSection === 'ARREGLOS' ? '0 0 20px rgba(239,68,68,0.4)' : 'none',
                display: 'flex', alignItems: 'center', gap: '0.4rem',
                opacity: canSeeArreglos ? 1 : 0.6
              }}
            >
              ✂️ ARREGLOS {!canSeeArreglos && <Lock size={12} style={{ marginLeft: '4px' }} />}
            </button>

            <button
              onClick={() => handleSwitchSection('SERIGRAFIA')}
              style={{
                padding: '0.65rem 1.35rem', borderRadius: '1rem',
                background: activeSection === 'SERIGRAFIA' ? 'linear-gradient(135deg,#3b82f6,#1d4ed8)' : 'transparent',
                color: activeSection === 'SERIGRAFIA' ? 'white' : '#64748B',
                border: 'none', fontWeight: 1000, fontSize: '0.82rem', textTransform: 'uppercase',
                cursor: 'pointer', transition: 'all 0.2s',
                boxShadow: activeSection === 'SERIGRAFIA' ? '0 0 20px rgba(59,130,246,0.4)' : 'none',
                display: 'flex', alignItems: 'center', gap: '0.4rem',
                opacity: canSeeSerigrafia ? 1 : 0.6
              }}
            >
              🎨 SERIGRAFÍA {!canSeeSerigrafia && <Lock size={12} style={{ marginLeft: '4px' }} />}
            </button>

            <button
              onClick={() => handleSwitchSection('BORDADO')}
              style={{
                padding: '0.65rem 1.35rem', borderRadius: '1rem',
                background: activeSection === 'BORDADO' ? 'linear-gradient(135deg,#8b5cf6,#6d28d9)' : 'transparent',
                color: activeSection === 'BORDADO' ? 'white' : '#64748B',
                border: 'none', fontWeight: 1000, fontSize: '0.82rem', textTransform: 'uppercase',
                cursor: 'pointer', transition: 'all 0.2s',
                boxShadow: activeSection === 'BORDADO' ? '0 0 20px rgba(139,92,246,0.4)' : 'none',
                display: 'flex', alignItems: 'center', gap: '0.4rem',
                opacity: canSeeBordado ? 1 : 0.6
              }}
            >
              🧵 BORDADO {!canSeeBordado && <Lock size={12} style={{ marginLeft: '4px' }} />}
            </button>

            <button
              onClick={() => handleSwitchSection('RECOLECCION')}
              style={{
                padding: '0.65rem 1.35rem', borderRadius: '1rem',
                background: activeSection === 'RECOLECCION' ? 'linear-gradient(135deg,#10b981,#047857)' : 'transparent',
                color: activeSection === 'RECOLECCION' ? 'white' : '#64748B',
                border: 'none', fontWeight: 1000, fontSize: '0.82rem', textTransform: 'uppercase',
                cursor: 'pointer', transition: 'all 0.2s',
                boxShadow: activeSection === 'RECOLECCION' ? '0 0 20px rgba(16,185,129,0.4)' : 'none',
                display: 'flex', alignItems: 'center', gap: '0.4rem',
                opacity: canSeeRecoleccion ? 1 : 0.6
              }}
            >
              <Truck size={15} /> RECOLECCIÓN {!canSeeRecoleccion && <Lock size={12} style={{ marginLeft: '4px' }} />}
            </button>
          </div>
        </div>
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

      {/* Module Internal Sub-Tabs Navigation (Pestaña 1: Captura | Pestaña 2: Monitor) */}
      <div style={{ display: 'flex', borderBottom: '1px solid rgba(255,255,255,0.08)', gap: '1rem' }}>
        {canCapture && (
          <button
            onClick={() => setModuleTab('capture')}
            style={{
              padding: '0.875rem 1.75rem',
              border: 'none',
              borderBottom: moduleTab === 'capture' ? '3px solid #ef4444' : '3px solid transparent',
              background: 'transparent',
              color: moduleTab === 'capture' ? 'white' : '#64748b',
              fontWeight: 1000,
              fontSize: '0.85rem',
              textTransform: 'uppercase',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '0.5rem',
              transition: 'all 0.2s'
            }}
          >
            <FileText size={18} color={moduleTab === 'capture' ? '#ef4444' : '#64748b'} />
            1. CAPTURA Y REGISTRO
          </button>
        )}

        {canMonitor && (
          <button
            onClick={() => setModuleTab('monitor')}
            style={{
              padding: '0.875rem 1.75rem', border: 'none',
              borderBottom: moduleTab === 'monitor' ? '3px solid #ef4444' : '3px solid transparent',
              background: 'transparent', color: moduleTab === 'monitor' ? 'white' : '#64748b',
              fontWeight: 1000, fontSize: '0.85rem', textTransform: 'uppercase',
              cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.5rem', transition: 'all 0.2s'
            }}
          >
            <LayoutDashboard size={18} color={moduleTab === 'monitor' ? '#ef4444' : '#64748b'} />
            2. MONITOR DE SEGUIMIENTO ({records.filter(r => r.status !== 'CANCELADO').length})
          </button>
        )}

        {/* BUZÓN tab — visible to all with module access */}
        {(canCapture || canMonitor) && (
          <button
            onClick={() => setModuleTab('inbox')}
            style={{
              padding: '0.875rem 1.75rem', border: 'none',
              borderBottom: moduleTab === 'inbox' ? '3px solid #f59e0b' : '3px solid transparent',
              background: 'transparent', color: moduleTab === 'inbox' ? 'white' : '#64748b',
              fontWeight: 1000, fontSize: '0.85rem', textTransform: 'uppercase',
              cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.5rem', transition: 'all 0.2s',
              position: 'relative'
            }}
          >
            <Bell size={18} color={moduleTab === 'inbox' ? '#f59e0b' : '#64748b'} />
            3. BUZÓN
            {notifications.length > 0 && (
              <span style={{
                position: 'absolute', top: '6px', right: '6px',
                background: '#ef4444', color: 'white',
                borderRadius: '999px', fontSize: '0.6rem', fontWeight: 900,
                padding: '1px 5px', minWidth: '16px', textAlign: 'center'
              }}>{notifications.length}</span>
            )}
          </button>
        )}
      </div>

      {/* PESTAÑA 1: CAPTURA Y REGISTRO */}
      {moduleTab === 'capture' && canCapture && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '1.5rem' }}>
          
          {/* Operator Form */}
          <div style={{
            background: 'rgba(15,23,42,0.6)',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: '1.5rem',
            padding: '1.5rem',
            backdropFilter: 'blur(12px)',
            boxShadow: '0 20px 25px -5px rgba(0,0,0,0.3)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
              <h3 style={{ fontSize: '1.1rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                {activeSection === 'RECOLECCION' ? <Truck size={18} color="#10b981" /> : <FileText size={18} color="#ef4444" />}
                FORMULARIO DE REGISTRO - {SECTION_LABELS[activeSection] || activeSection}
              </h3>
              <span style={{
                fontSize: '0.65rem',
                background: activeSection === 'RECOLECCION' ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)',
                color: activeSection === 'RECOLECCION' ? '#34d399' : '#ef4444',
                padding: '0.2rem 0.6rem', borderRadius: '0.5rem', fontWeight: 900, textTransform: 'uppercase'
              }}>
                {activeSection === 'RECOLECCION' ? 'COMPRAS / LOGÍSTICA' : 'CAPTURA'}
              </span>
            </div>

            {formMessage && (
              <div style={{
                padding: '0.75rem 1rem',
                borderRadius: '0.75rem',
                marginBottom: '1rem',
                fontSize: '0.8rem',
                fontWeight: 900,
                background: formMessage.type === 'error' ? 'rgba(239,68,68,0.15)' : 'rgba(34,197,94,0.15)',
                border: `1px solid ${formMessage.type === 'error' ? 'rgba(239,68,68,0.3)' : 'rgba(34,197,94,0.3)'}`,
                color: formMessage.type === 'error' ? '#f87171' : '#4ade80'
              }}>
                {formMessage.text}
              </div>
            )}

            <form onSubmit={handleCreateOrder} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    NÚMERO DE PEDIDO *
                  </label>
                  <input
                    type="text"
                    placeholder={activeSection === 'RECOLECCION' ? 'Ej: 30474' : 'Ej: 54109'}
                    value={formData.pedido_num}
                    onChange={e => setFormData({ ...formData, pedido_num: e.target.value })}
                    style={{
                      width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem',
                      padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none'
                    }}
                    required
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    NOMBRE DEL CLIENTE *
                  </label>
                  <input
                    type="text"
                    placeholder="Ej: CORPORACIÓN INDUSTRIAL SUR"
                    value={formData.cliente}
                    onChange={e => setFormData({ ...formData, cliente: e.target.value })}
                    style={{
                      width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem',
                      padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none'
                    }}
                    required
                  />
                </div>
              </div>

              {activeSection === 'RECOLECCION' ? (
                <>
                  {/* Campos separados: Proveedor + # de Cotización del Proveedor */}
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                    <div>
                      <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                        PROVEEDOR *
                      </label>
                      <input
                        type="text"
                        list="recoleccion-suppliers-list"
                        placeholder="Ej: DISTRIBUIDORA TEXTIL SA"
                        value={formData.proveedor_nombre}
                        onChange={e => setFormData({ ...formData, proveedor_nombre: e.target.value })}
                        style={{
                          width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(16,185,129,0.35)', borderRadius: '0.75rem',
                          padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none'
                        }}
                        required
                      />
                      <datalist id="recoleccion-suppliers-list">
                        {suppliers.map(s => (
                          <option key={s.id} value={s.name} />
                        ))}
                      </datalist>
                    </div>

                    <div>
                      <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                        # DE COTIZACIÓN DEL PROVEEDOR *
                      </label>
                      <input
                        type="text"
                        placeholder="Ej: COT-8841"
                        value={formData.numero_cotizacion}
                        onChange={e => setFormData({ ...formData, numero_cotizacion: e.target.value })}
                        style={{
                          width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(16,185,129,0.35)', borderRadius: '0.75rem',
                          padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none'
                        }}
                        required
                      />
                    </div>
                  </div>

                  {/* Observaciones / Método de Pago (Obligatorio en RECOLECCIÓN) */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.3rem' }}>
                      <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#34d399', textTransform: 'uppercase' }}>
                        OBSERVACIONES / MÉTODO DE PAGO *
                      </label>
                      <span style={{ fontSize: '0.65rem', fontWeight: 900, color: (formData.observaciones || '').length >= 240 ? '#f59e0b' : '#64748b' }}>
                        {(formData.observaciones || '').length}/250 MÁX
                      </span>
                    </div>
                    <input
                      type="text"
                      placeholder="Ej: Efectivo - recolectar con encargada de compras / Ya pagado por transferencia..."
                      maxLength={250}
                      value={formData.observaciones || ''}
                      onChange={e => setFormData({ ...formData, observaciones: e.target.value.slice(0, 250) })}
                      style={{
                        width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(16,185,129,0.35)', borderRadius: '0.75rem',
                        padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none'
                      }}
                      required
                    />
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', marginTop: '0.5rem' }}>
                      {[
                        'Efectivo - recolectar con encargada de compras',
                        'Ya pagado / Transferencia',
                        'Pago contra entrega (Cheque / Efectivo)',
                        'Crédito proveedor'
                      ].map(preset => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setFormData(prev => ({ ...prev, observaciones: preset }))}
                          style={{
                            padding: '0.25rem 0.6rem', borderRadius: '0.5rem', fontSize: '0.65rem', fontWeight: 800,
                            background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.25)',
                            color: '#6ee7b7', cursor: 'pointer'
                          }}
                        >
                          + {preset}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {/* PROVEEDOR — required for ARREGLOS, optional/informational for auth sections */}
                  {activeSection === 'ARREGLOS' ? (
                    <div>
                      <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                        PROVEEDOR ASIGNADO *
                      </label>
                      <select
                        value={formData.proveedor_nombre}
                        onChange={e => setFormData({ ...formData, proveedor_nombre: e.target.value })}
                        style={{
                          width: '100%', background: '#0b0e14', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem',
                          padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none', cursor: 'pointer'
                        }}
                        required
                      >
                        <option value="">SELECCIONAR PROVEEDOR...</option>
                        {suppliers.map(s => (
                          <option key={s.id} value={s.name}>{s.name}</option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <div style={{
                      padding: '0.75rem 1rem', borderRadius: '0.75rem',
                      background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.3)',
                      display: 'flex', alignItems: 'center', gap: '0.5rem'
                    }}>
                      <Bell size={16} color="#f59e0b" style={{ flexShrink: 0 }} />
                      <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#fbbf24' }}>
                        🔔 FLUJO DE AUTORIZACIÓN: El proveedor y cotización serán asignados por el Designador tras guardar este pedido. Se enviará notificación automática al Buzón.
                      </span>
                    </div>
                  )}

                  {/* CAMPO: OBSERVACIONES (Instrucciones completas al proveedor) */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.3rem' }}>
                      <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>
                        OBSERVACIONES (INSTRUCCIONES AL PROVEEDOR)
                      </label>
                      <span style={{ fontSize: '0.65rem', fontWeight: 900, color: (formData.observaciones || '').length >= 240 ? '#f59e0b' : '#64748b' }}>
                        {(formData.observaciones || '').length}/250 MÁX
                      </span>
                    </div>
                    <input
                      type="text"
                      placeholder="Ej: Bastilla 2cm / Doble costura / Hilo azul..."
                      maxLength={250}
                      value={formData.observaciones || ''}
                      onChange={e => setFormData({ ...formData, observaciones: e.target.value.slice(0, 250) })}
                      style={{
                        width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem',
                        padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none'
                      }}
                    />
                  </div>

                  {/* Multiple Processes Add Area */}
                  <div style={{ background: 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '1rem', border: '1px dashed rgba(255,255,255,0.1)', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                    <span style={{ fontSize: '0.7rem', fontWeight: 1000, color: '#3b82f6', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      ⚙️ AGREGAR PROCESO(S) AL PEDIDO
                    </span>

                    <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr auto', gap: '0.75rem' }}>
                      <div>
                        <label style={{ fontSize: '0.6rem', fontWeight: 900, color: '#64748b', textTransform: 'uppercase', display: 'block', marginBottom: '0.2rem' }}>
                          PROCESO A REALIZAR
                        </label>
                        <select
                          value={tempProcessName}
                          onChange={e => setTempProcessName(e.target.value)}
                          style={{
                            width: '100%', background: '#0b0e14', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.6rem',
                            padding: '0.5rem 0.75rem', color: 'white', fontWeight: 800, fontSize: '0.8rem', outline: 'none'
                          }}
                        >
                          <option value="">SELECCIONAR PROCESO...</option>
                          {processTypes.map(pt => (
                            <option key={pt.id} value={pt.name}>
                              {pt.name} {canSeeCosts && pt.unit_cost ? `($${pt.unit_cost}/pz)` : ''}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label style={{ fontSize: '0.6rem', fontWeight: 900, color: '#64748b', textTransform: 'uppercase', display: 'block', marginBottom: '0.2rem' }}>
                          PIEZAS
                        </label>
                        <input
                          type="number"
                          placeholder="Ej: 100"
                          min="1"
                          value={tempProcessPiezas}
                          onChange={e => setTempProcessPiezas(e.target.value)}
                          style={{
                            width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.6rem',
                            padding: '0.5rem 0.75rem', color: 'white', fontWeight: 800, fontSize: '0.8rem', outline: 'none'
                          }}
                        />
                      </div>

                      <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                        <button
                          type="button"
                          onClick={handleAddProcessToOrder}
                          style={{
                            padding: '0.55rem 1rem', borderRadius: '0.6rem', background: '#3b82f6', color: 'white', border: 'none',
                            fontWeight: 1000, fontSize: '0.75rem', cursor: 'pointer', textTransform: 'uppercase', whiteSpace: 'nowrap'
                          }}
                        >
                          + AÑADIR
                        </button>
                      </div>
                    </div>

                    {/* List of attached processes */}
                    {addedProcesses.length > 0 && (
                      <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                        <span style={{ fontSize: '0.65rem', fontWeight: 900, color: '#94a3b8', textTransform: 'uppercase' }}>
                          PROCESOS AGREGADOS A ESTE PEDIDO ({addedProcesses.length}):
                        </span>
                        {addedProcesses.map((p) => (
                          <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.5rem 0.75rem', background: 'rgba(255,255,255,0.03)', borderRadius: '0.5rem', border: '1px solid rgba(255,255,255,0.06)' }}>
                            <div>
                              <span style={{ fontWeight: 900, fontSize: '0.8rem', color: 'white', textTransform: 'uppercase' }}>
                                {p.proceso_nombre}
                              </span>
                              <span style={{ fontSize: '0.75rem', color: '#3b82f6', fontWeight: 900, marginLeft: '0.5rem' }}>
                                ({p.total_piezas} PZ)
                              </span>
                              {canSeeCosts && (
                                <span style={{ fontSize: '0.75rem', color: '#22c55e', fontWeight: 900, marginLeft: '0.75rem' }}>
                                  ${p.unit_cost.toFixed(2)}/pz = ${p.total_cost.toFixed(2)}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => handleRemoveProcessFromOrder(p.id)}
                              style={{ background: 'rgba(239,68,68,0.15)', border: 'none', color: '#f87171', padding: '0.3rem', borderRadius: '0.4rem', cursor: 'pointer' }}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        ))}

                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '0.4rem', borderTop: '1px solid rgba(255,255,255,0.08)', fontSize: '0.8rem', fontWeight: 1000, color: 'white' }}>
                          <span>PIEZAS TOTALES: {addedProcesses.reduce((a, b) => a + b.total_piezas, 0)} PZ</span>
                          {canSeeCosts && (
                            <span style={{ color: '#22c55e' }}>TOTAL: ${addedProcesses.reduce((a, b) => a + b.total_cost, 0).toLocaleString('es-MX', { minimumFractionDigits: 2 })}</span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              <button
                type="submit"
                disabled={formSubmitting}
                style={{
                  marginTop: '0.5rem',
                  width: '100%',
                  padding: '0.875rem',
                  borderRadius: '0.875rem',
                  background: activeSection === 'RECOLECCION'
                    ? 'linear-gradient(135deg, #10b981, #047857)'
                    : 'linear-gradient(135deg, #ef4444, #dc2626)',
                  border: 'none',
                  color: 'white',
                  fontWeight: 1000,
                  fontSize: '0.85rem',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  cursor: 'pointer',
                  boxShadow: activeSection === 'RECOLECCION'
                    ? '0 4px 15px rgba(16,185,129,0.4)'
                    : '0 4px 15px rgba(239,68,68,0.4)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.5rem'
                }}
              >
                <Printer size={18} /> {activeSection === 'RECOLECCION' ? 'GENERAR E IMPRIMIR ETIQUETA DE RECOLECCIÓN' : 'GENERAR E IMPRIMIR ETIQUETA QR'}
              </button>
            </form>
          </div>

          {/* Sequential QR Scanner */}
          <div style={{
            background: 'rgba(15,23,42,0.6)',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: '1.5rem',
            padding: '1.5rem',
            backdropFilter: 'blur(12px)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            boxShadow: '0 20px 25px -5px rgba(0,0,0,0.3)'
          }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
                <h3 style={{ fontSize: '1.1rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <QrCode size={18} color="#3b82f6" /> LECTOR DE ESCANEO DE ETIQUETA QR
                </h3>
                <span style={{ fontSize: '0.65rem', background: 'rgba(59,130,246,0.15)', color: '#3b82f6', padding: '0.2rem 0.6rem', borderRadius: '0.5rem', fontWeight: 900, textTransform: 'uppercase' }}>
                  SECUENCIAL
                </span>
              </div>

              {scanFeedback && (
                <div style={{
                  padding: '0.875rem 1rem',
                  borderRadius: '0.875rem',
                  marginBottom: '1.25rem',
                  fontSize: '0.85rem',
                  fontWeight: 900,
                  background: scanFeedback.type === 'error' ? 'rgba(239,68,68,0.15)' : scanFeedback.type === 'info' ? 'rgba(59,130,246,0.15)' : 'rgba(34,197,94,0.15)',
                  border: `1px solid ${scanFeedback.type === 'error' ? 'rgba(239,68,68,0.3)' : scanFeedback.type === 'info' ? 'rgba(59,130,246,0.3)' : 'rgba(34,197,94,0.3)'}`,
                  color: scanFeedback.type === 'error' ? '#f87171' : scanFeedback.type === 'info' ? '#60a5fa' : '#4ade80'
                }}>
                  {scanFeedback.text}
                </div>
              )}

              <form onSubmit={handleQRScan} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    CÓDIGO QR COMPLETO DE ETIQUETA (OBLIGATORIO)
                  </label>
                  <input
                    ref={captureScanInputRef}
                    type="text"
                    placeholder="ESCANEE CÓDIGO QR COMPLETO (Ej: EXT-REC-30474-418)..."
                    value={scanCode}
                    onChange={e => setScanCode(e.target.value.replace(/['’`´]/g, '-'))}
                    autoFocus
                    style={{
                      width: '100%', background: 'rgba(2,6,23,0.9)', border: '2px solid #3b82f6', borderRadius: '0.75rem',
                      padding: '0.75rem 1rem', color: 'white', fontWeight: 1000, fontSize: '0.95rem', outline: 'none',
                      boxShadow: '0 0 15px rgba(59,130,246,0.2)'
                    }}
                  />
                </div>

                <div style={{ background: 'rgba(255,255,255,0.02)', padding: '1rem', borderRadius: '1rem', border: '1px solid rgba(255,255,255,0.05)', fontSize: '0.75rem', color: '#94a3b8' }}>
                  <p style={{ fontWeight: 900, color: 'white', marginBottom: '0.4rem', textTransform: 'uppercase' }}>📌 FLUJO DE ESCANEO ESTRICTO (SOLO QR COMPLETO):</p>
                  <p style={{ marginBottom: '0.25rem' }}>• <b>1er Escaneo:</b> Registra <span style={{ color: '#f59e0b', fontWeight: 900 }}>SALIDA A PROVEEDOR / RECOLECCIÓN</span> (fecha y hora exacta).</p>
                  <p style={{ marginBottom: '0.25rem' }}>• <b>2do Escaneo:</b> Registra <span style={{ color: '#22c55e', fontWeight: 900 }}>RECEPCIÓN EN ALMACÉN</span> y calcula el tiempo de reacción.</p>
                  <p style={{ color: '#f87171', fontWeight: 800 }}>• ⚠️ No se acepta solo el # de pedido; debe escanearse el código QR completo de la etiqueta.</p>
                </div>
              </form>
            </div>
          </div>

        </div>
      )}

      {/* PESTAÑA 2: MONITOR DE SEGUIMIENTO */}
      {moduleTab === 'monitor' && canMonitor && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>

          {/* Lector Rápido de Código QR en Monitor */}
          <div style={{
            background: 'rgba(15,23,42,0.7)',
            border: '2px solid rgba(59,130,246,0.3)',
            borderRadius: '1.25rem',
            padding: '1.25rem',
            backdropFilter: 'blur(12px)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.75rem',
            boxShadow: '0 10px 25px -5px rgba(59,130,246,0.1)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <QrCode size={20} color="#3b82f6" />
                <span style={{ fontWeight: 1000, fontSize: '0.9rem', color: 'white', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                  LECTOR DE ESCANEO DE ETIQUETA QR
                </span>
                <span style={{ fontSize: '0.65rem', background: 'rgba(239,68,68,0.2)', color: '#f87171', padding: '0.15rem 0.5rem', borderRadius: '0.4rem', fontWeight: 900, textTransform: 'uppercase' }}>
                  SOLO QR COMPLETO
                </span>
              </div>
              <span style={{ fontSize: '0.7rem', color: '#94a3b8', fontWeight: 800 }}>
                1er Scan: <b style={{ color: '#f59e0b' }}>{activeSection === 'RECOLECCION' ? 'Salida a Recolección' : 'Salida'}</b> | 2do Scan: <b style={{ color: '#22c55e' }}>Recepción</b>
              </span>
            </div>

            {scanFeedback && (
              <div style={{
                padding: '0.75rem 1rem',
                borderRadius: '0.75rem',
                fontSize: '0.85rem',
                fontWeight: 900,
                background: scanFeedback.type === 'error' ? 'rgba(239,68,68,0.15)' : scanFeedback.type === 'info' ? 'rgba(59,130,246,0.15)' : 'rgba(34,197,94,0.15)',
                border: `1px solid ${scanFeedback.type === 'error' ? 'rgba(239,68,68,0.3)' : scanFeedback.type === 'info' ? 'rgba(59,130,246,0.3)' : 'rgba(34,197,94,0.3)'}`,
                color: scanFeedback.type === 'error' ? '#f87171' : scanFeedback.type === 'info' ? '#60a5fa' : '#4ade80'
              }}>
                {scanFeedback.text}
              </div>
            )}

            <form onSubmit={handleQRScan} style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
              <div style={{ position: 'relative', flex: 1 }}>
                <input
                  ref={monitorScanInputRef}
                  type="text"
                  placeholder="ESCANEE CON PISTOLA O DIGITE CÓDIGO QR COMPLETO (Ej: EXT-ARR-30474-302 o EXT-REC-30474-418)..."
                  value={scanCode}
                  onChange={e => setScanCode(e.target.value.replace(/['’`´]/g, '-'))}
                  autoFocus
                  style={{
                    width: '100%', background: 'rgba(2,6,23,0.9)', border: '2px solid #3b82f6', borderRadius: '0.75rem',
                    padding: '0.75rem 1rem', color: 'white', fontWeight: 1000, fontSize: '0.9rem', outline: 'none',
                    boxShadow: '0 0 15px rgba(59,130,246,0.2)'
                  }}
                />
              </div>
              <button
                type="submit"
                style={{
                  padding: '0.75rem 1.5rem',
                  borderRadius: '0.75rem',
                  background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)',
                  border: 'none',
                  color: 'white',
                  fontWeight: 1000,
                  fontSize: '0.85rem',
                  cursor: 'pointer',
                  textTransform: 'uppercase',
                  whiteSpace: 'nowrap'
                }}
              >
                PROCESAR
              </button>
            </form>
          </div>
          
          {/* Summary Cards Row */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem' }}>
            <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: '1px solid rgba(255,255,255,0.08)' }}>
              <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>TOTAL ÓRDENES ACTIVAS</span>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', marginTop: '0.2rem', flexWrap: 'wrap' }}>
                <p style={{ fontSize: '1.75rem', fontWeight: 1000, color: 'white', margin: 0 }}>{totalOrdersCount}</p>
                <span style={{ fontSize: '0.68rem', color: '#38bdf8', fontWeight: 900 }}>({displayedStageRecords.length} EN SUB-PESTAÑA)</span>
              </div>
              {(overdueNoFirstScanCount + overdueNoSecondScanCount) > 0 && (
                <span style={{ display: 'inline-block', marginTop: '0.35rem', fontSize: '0.62rem', fontWeight: 900, color: '#f87171', background: 'rgba(239,68,68,0.15)', border: '1px solid rgba(239,68,68,0.35)', padding: '0.15rem 0.5rem', borderRadius: '0.4rem' }}>
                  🚨 {overdueNoFirstScanCount + overdueNoSecondScanCount} REZAGADA(S) &gt; {activeSlaConfig.maxBusinessDays}D HÁB.
                </span>
              )}
            </div>

            {activeSection === 'RECOLECCION' ? (
              <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: overdueNoFirstScanCount > 0 ? '1px solid rgba(239,68,68,0.45)' : '1px solid rgba(255,255,255,0.08)' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>SIN 1ER SCAN (LOGÍSTICA)</span>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', marginTop: '0.2rem' }}>
                  <p style={{ fontSize: '1.75rem', fontWeight: 1000, color: overdueNoFirstScanCount > 0 ? '#ef4444' : '#f59e0b', margin: 0 }}>{capturadosRecords.length}</p>
                  <span style={{ fontSize: '0.68rem', color: overdueNoFirstScanCount > 0 ? '#f87171' : '#94a3b8', fontWeight: 900 }}>
                    {overdueNoFirstScanCount > 0 ? `${overdueNoFirstScanCount} EN ROJO (>${activeSlaConfig.maxBusinessDays}D HÁB.)` : `EN SLA (≤${activeSlaConfig.maxBusinessDays}D HÁB.)`}
                  </span>
                </div>
              </div>
            ) : (
              <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: '1px solid rgba(255,255,255,0.08)' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>TOTAL PIEZAS EN PROCESO</span>
                <p style={{ fontSize: '1.75rem', fontWeight: 1000, color: '#3b82f6', marginTop: '0.2rem', marginBottom: 0 }}>{totalPiecesCount.toLocaleString()}</p>
              </div>
            )}

            <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: '1px solid rgba(255,255,255,0.08)' }}>
              <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>TIEMPO PROM. HÁBIL (L-V)</span>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', marginTop: '0.2rem', flexWrap: 'wrap' }}>
                <p style={{ fontSize: '1.5rem', fontWeight: 1000, color: avgFirstScanMs !== null ? getReactionSla(avgFirstScanMs, activeSection).color : '#64748b', margin: 0 }}>
                  {avgFirstScanMs !== null ? formatBusinessDuration(avgFirstScanMs) : '—'}
                </p>
                <span style={{ fontSize: '0.65rem', color: '#94a3b8', fontWeight: 800 }}>Captura → 1er Scan</span>
              </div>
              <span style={{ display: 'block', marginTop: '0.25rem', fontSize: '0.65rem', color: '#64748b', fontWeight: 800 }}>
                Ciclo total (2do Scan): <b style={{ color: avgTotalCycleMs !== null ? getReactionSla(avgTotalCycleMs, activeSection, true).color : '#94a3b8' }}>{avgTotalCycleMs !== null ? formatBusinessDuration(avgTotalCycleMs) : '—'}</b>
              </span>
            </div>

            {activeSection === 'RECOLECCION' ? (
              <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: overdueNoSecondScanCount > 0 ? '1px solid rgba(239,68,68,0.45)' : '1px solid rgba(255,255,255,0.08)' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>EN RUTA (PEND. 2DO SCAN)</span>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', marginTop: '0.2rem' }}>
                  <p style={{ fontSize: '1.75rem', fontWeight: 1000, color: overdueNoSecondScanCount > 0 ? '#ef4444' : '#10b981', margin: 0 }}>{enTransitoRecords.length}</p>
                  <span style={{ fontSize: '0.68rem', color: overdueNoSecondScanCount > 0 ? '#f87171' : '#34d399', fontWeight: 900 }}>
                    {overdueNoSecondScanCount > 0 ? `${overdueNoSecondScanCount} EN ROJO (>${activeSlaConfig.maxBusinessDays}D HÁB.)` : `${recepcionRecords.length} RECIBIDAS`}
                  </span>
                </div>
              </div>
            ) : canSeeCosts && (
              <div style={{ background: 'rgba(15,23,42,0.6)', padding: '1.25rem', borderRadius: '1.25rem', border: '1px solid rgba(255,255,255,0.08)' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase' }}>MONTO TOTAL FACTURABLE</span>
                <p style={{ fontSize: '1.75rem', fontWeight: 1000, color: '#22c55e', marginTop: '0.2rem', marginBottom: 0 }}>
                  ${totalCostSum.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </p>
              </div>
            )}
          </div>

          {/* Filter Bar & Export Actions */}
          <div style={{
            background: 'rgba(15,23,42,0.6)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '1.5rem', padding: '1.25rem',
            display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', flex: 1 }}>
              
              {/* Search bar */}
              <div style={{ position: 'relative', minWidth: '240px' }}>
                <Search size={16} color="#64748b" style={{ position: 'absolute', left: '0.875rem', top: '50%', transform: 'translateY(-50%)' }} />
                <input
                  type="text"
                  placeholder={activeSection === 'RECOLECCION' ? 'BUSCAR PEDIDO, CLIENTE, PROVEEDOR, COTIZACIÓN...' : 'BUSCAR POR PEDIDO, CLIENTE, PROCESO, QR...'}
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  style={{
                    width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem',
                    padding: '0.6rem 0.875rem 0.6rem 2.5rem', color: 'white', fontWeight: 800, fontSize: '0.8rem', outline: 'none'
                  }}
                />
              </div>

              {/* Supplier Filter */}
              <select
                value={filterSupplier}
                onChange={e => setFilterSupplier(e.target.value)}
                style={{
                  background: '#0b0e14', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem',
                  padding: '0.6rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.8rem', outline: 'none', cursor: 'pointer', maxWidth: '260px'
                }}
              >
                <option value="ALL">TODOS LOS PROVEEDORES</option>
                {uniqueFilterSuppliers.map(supName => (
                  <option key={supName} value={supName}>{supName}</option>
                ))}
              </select>

              {/* Status Filter */}
              <select
                value={filterStatus}
                onChange={e => {
                  const val = e.target.value
                  setFilterStatus(val)
                  if (val === 'CANCELADO') {
                    setShowCancelledOnly(true)
                  } else {
                    setShowCancelledOnly(false)
                    if (val === 'PENDIENTE' || val === 'PENDIENTE_ASIGNACION') setMonitorStageTab('capturados')
                    else if (val === 'ENTREGADO_PROVEEDOR') setMonitorStageTab('en_transito')
                    else if (val === 'RECIBIDO') setMonitorStageTab('recepcion')
                  }
                }}
                style={{
                  background: '#0b0e14', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem',
                  padding: '0.6rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.8rem', outline: 'none', cursor: 'pointer'
                }}
              >
                <option value="ALL">TODOS LOS ESTATUS ({records.length})</option>
                <option value="PENDIENTE_ASIGNACION">PENDIENTE DE ASIGNACIÓN</option>
                <option value="PENDIENTE">PENDIENTE (SIN 1ER SCAN)</option>
                <option value="ENTREGADO_PROVEEDOR">EN TRÁNSITO / SALIDA (1ER SCAN)</option>
                <option value="RECIBIDO">RECIBIDO EN ALMACÉN (2DO SCAN)</option>
                <option value="CANCELADO">CANCELADO</option>
              </select>

              {cancelledRecords.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowCancelledOnly(prev => !prev)}
                  style={{
                    padding: '0.55rem 0.875rem', borderRadius: '0.75rem', fontSize: '0.72rem', fontWeight: 900,
                    textTransform: 'uppercase', cursor: 'pointer',
                    background: showCancelledOnly ? 'rgba(239,68,68,0.25)' : 'rgba(239,68,68,0.08)',
                    border: `1px solid ${showCancelledOnly ? '#ef4444' : 'rgba(239,68,68,0.3)'}`,
                    color: '#f87171'
                  }}
                >
                  🚫 CANCELADOS ({cancelledRecords.length})
                </button>
              )}
            </div>

            {/* Admin Buttons (Gestión de Catálogo & Exportación) */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              {isMaster && (
                <button
                  onClick={() => setShowCatalogModal(true)}
                  style={{
                    padding: '0.65rem 1rem', borderRadius: '0.75rem', background: 'rgba(139,92,246,0.15)',
                    border: '1px solid rgba(139,92,246,0.3)', color: '#c084fc', fontWeight: 1000, fontSize: '0.75rem',
                    cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', textTransform: 'uppercase'
                  }}
                >
                  ⚙️ PROCESOS Y PROVEEDORES
                </button>
              )}

              {canSeeReports && (
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button
                    onClick={() => exportReconciliationReport('excel')}
                    style={{
                      padding: '0.65rem 1rem', borderRadius: '0.75rem', background: 'rgba(34,197,94,0.15)',
                      border: '1px solid rgba(34,197,94,0.3)', color: '#4ade80', fontWeight: 1000, fontSize: '0.75rem',
                      cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', textTransform: 'uppercase'
                    }}
                  >
                    <Download size={14} /> EXCEL (AUDITORÍA)
                  </button>

                  <button
                    onClick={() => exportReconciliationReport('csv')}
                    style={{
                      padding: '0.65rem 1rem', borderRadius: '0.75rem', background: 'rgba(255,255,255,0.05)',
                      border: '1px solid rgba(255,255,255,0.1)', color: '#cbd5e1', fontWeight: 1000, fontSize: '0.75rem',
                      cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', textTransform: 'uppercase'
                    }}
                  >
                    CSV
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* 3 Sub-pestañas de Etapa dentro de 2. MONITOR DE SEGUIMIENTO (Aplica a los 4 submódulos) */}
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
            gap: '0.75rem'
          }}>
            {[
              {
                id: 'capturados',
                title: '1. CAPTURADOS / POR ENTREGAR',
                subtitle: 'SIN 1ER SCAN',
                count: capturadosRecords.length,
                overdue: overdueNoFirstScanCount,
                accent: '#38bdf8',
                bgActive: 'rgba(56,189,248,0.14)',
                borderActive: 'rgba(56,189,248,0.5)'
              },
              {
                id: 'en_transito',
                title: '2. EN TRÁNSITO / SALIDA',
                subtitle: '1ER SCAN · SIN 2DO SCAN',
                count: enTransitoRecords.length,
                overdue: overdueNoSecondScanCount,
                accent: '#f59e0b',
                bgActive: 'rgba(245,158,11,0.14)',
                borderActive: 'rgba(245,158,11,0.5)'
              },
              {
                id: 'recepcion',
                title: '3. RECEPCIÓN (COMPLETADOS)',
                subtitle: '2DO SCAN COMPLETADO',
                count: recepcionRecords.length,
                overdue: 0,
                accent: '#22c55e',
                bgActive: 'rgba(34,197,94,0.14)',
                borderActive: 'rgba(34,197,94,0.5)'
              }
            ].map(stage => {
              const isActive = !showCancelledOnly && monitorStageTab === stage.id
              return (
                <button
                  key={stage.id}
                  type="button"
                  onClick={() => {
                    setShowCancelledOnly(false)
                    setMonitorStageTab(stage.id)
                  }}
                  style={{
                    padding: '0.9rem 1.15rem',
                    borderRadius: '1rem',
                    background: isActive ? stage.bgActive : 'rgba(15,23,42,0.55)',
                    border: `1.5px solid ${isActive ? stage.borderActive : 'rgba(255,255,255,0.07)'}`,
                    cursor: 'pointer',
                    textAlign: 'left',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.75rem',
                    transition: 'all 0.2s'
                  }}
                >
                  <div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 1000, color: isActive ? 'white' : '#94a3b8', textTransform: 'uppercase' }}>
                      {stage.title}
                    </div>
                    <div style={{ fontSize: '0.62rem', fontWeight: 800, color: isActive ? stage.accent : '#64748b', marginTop: '0.15rem', textTransform: 'uppercase' }}>
                      {stage.subtitle}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.25rem', flexShrink: 0 }}>
                    <span style={{
                      fontSize: '1.05rem', fontWeight: 1000, color: isActive ? 'white' : '#cbd5e1',
                      background: isActive ? `${stage.accent}33` : 'rgba(255,255,255,0.06)',
                      padding: '0.2rem 0.65rem', borderRadius: '999px', minWidth: '34px', textAlign: 'center'
                    }}>
                      {stage.count}
                    </span>
                    {stage.overdue > 0 && (
                      <span style={{ fontSize: '0.58rem', fontWeight: 900, color: '#f87171', background: 'rgba(239,68,68,0.2)', border: '1px solid rgba(239,68,68,0.45)', padding: '1px 6px', borderRadius: '999px', whiteSpace: 'nowrap' }}>
                        🚨 {stage.overdue} (&gt;{activeSlaConfig.maxBusinessDays}D HÁB.)
                      </span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>

          {/* Records Table (Columnas limpias y organizadas por etapa) */}
          <div className="glass" style={{
            borderRadius: '1.25rem', overflow: 'hidden', border: '1px solid rgba(255,255,255,0.06)',
            display: 'flex', flexDirection: 'column'
          }}>
            {/* Table Top Counter Banner */}
            <div style={{
              padding: '0.85rem 1.25rem', background: '#0b1120', borderBottom: '1px solid rgba(255,255,255,0.08)',
              display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem'
            }}>
              <span style={{ fontSize: '0.75rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <LayoutDashboard size={15} color="#38bdf8" />
                {showCancelledOnly
                  ? `ÓRDENES CANCELADAS (${SECTION_LABELS[activeSection] || activeSection})`
                  : monitorStageTab === 'capturados'
                    ? `CAPTURADOS / POR ENTREGAR — SIN 1ER SCAN (${SECTION_LABELS[activeSection] || activeSection})`
                    : monitorStageTab === 'en_transito'
                      ? `EN TRÁNSITO / SALIDA — PENDIENTES DE 2DO SCAN (${SECTION_LABELS[activeSection] || activeSection})`
                      : `RECEPCIÓN COMPLETADA — 2DO SCAN (${SECTION_LABELS[activeSection] || activeSection})`}
                <span style={{ fontSize: '0.68rem', background: 'rgba(59,130,246,0.18)', color: '#60a5fa', padding: '0.15rem 0.55rem', borderRadius: '0.4rem', fontWeight: 900 }}>
                  {displayedStageRecords.length} EN VISTA
                </span>
              </span>
              <span style={{ fontSize: '0.68rem', color: '#94a3b8', fontWeight: 800 }}>
                SLA ({SECTION_LABELS[activeSection] || activeSection}):{' '}
                <b style={{ color: '#e2e8f0' }}>{activeSlaConfig.label}</b> ·{' '}
                <b style={{ color: '#22c55e' }}>≤{activeSlaConfig.warningBusinessDays}d a tiempo</b> ·{' '}
                <b style={{ color: '#f59e0b' }}>{activeSlaConfig.warningBusinessDays}-{activeSlaConfig.maxBusinessDays}d por vencer</b> ·{' '}
                <b style={{ color: '#ef4444' }}>&gt;{activeSlaConfig.maxBusinessDays}d retraso</b>
              </span>
            </div>

            {(() => {
              const showCostCol = canSeeCosts && activeSection !== 'RECOLECCION'
              const isRecSection = activeSection === 'RECOLECCION'
              const stageKey = showCancelledOnly ? 'cancelados' : monitorStageTab

              const gridCols = stageKey === 'capturados'
                ? (showCostCol
                  ? 'minmax(150px, 1.3fr) minmax(150px, 1.3fr) minmax(220px, 2fr) minmax(165px, 1.3fr) minmax(105px, 0.9fr) minmax(250px, 1.8fr)'
                  : 'minmax(160px, 1.4fr) minmax(170px, 1.5fr) minmax(240px, 2.2fr) minmax(175px, 1.4fr) minmax(250px, 1.8fr)')
                : stageKey === 'en_transito'
                  ? (showCostCol
                    ? 'minmax(150px, 1.3fr) minmax(140px, 1.2fr) minmax(200px, 1.8fr) minmax(145px, 1.2fr) minmax(165px, 1.3fr) minmax(105px, 0.9fr) minmax(240px, 1.7fr)'
                    : 'minmax(155px, 1.3fr) minmax(155px, 1.3fr) minmax(220px, 2fr) minmax(150px, 1.2fr) minmax(170px, 1.4fr) minmax(240px, 1.7fr)')
                  : stageKey === 'recepcion'
                    ? (showCostCol
                      ? 'minmax(150px, 1.2fr) minmax(135px, 1.1fr) minmax(190px, 1.6fr) minmax(120px, 1fr) minmax(145px, 1.2fr) minmax(175px, 1.4fr) minmax(105px, 0.9fr) minmax(175px, 1.2fr)'
                      : 'minmax(155px, 1.3fr) minmax(150px, 1.2fr) minmax(210px, 1.8fr) minmax(125px, 1fr) minmax(155px, 1.3fr) minmax(180px, 1.4fr) minmax(175px, 1.2fr)')
                    : 'minmax(155px, 1.3fr) minmax(155px, 1.3fr) minmax(210px, 1.8fr) minmax(220px, 2fr) minmax(165px, 1.3fr)'

              return (
                <div style={{ overflowX: 'auto', width: '100%', maxHeight: '680px' }}>
                  <div style={{ minWidth: stageKey === 'recepcion' ? '1280px' : '1140px' }}>
                    <div style={{
                      display: 'grid',
                      gridTemplateColumns: gridCols,
                      gap: '0.75rem',
                      alignItems: 'center',
                      padding: '0.85rem 1.25rem', background: '#0b1120', borderBottom: '1px solid rgba(255,255,255,0.08)',
                      fontSize: '0.68rem', fontWeight: 900, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em',
                      position: 'sticky', top: 0, zIndex: 10
                    }}>
                      <div style={{ minWidth: 0 }}>PEDIDO / CLIENTE / QR</div>
                      <div style={{ minWidth: 0 }}>{isRecSection ? 'PROVEEDOR / # COTIZACIÓN' : 'PROVEEDOR'}</div>
                      <div style={{ minWidth: 0 }}>{isRecSection ? 'PROCESO / MÉTODO DE PAGO' : 'PROCESO(S) / PIEZAS'}</div>
                      {stageKey === 'capturados' && <div style={{ minWidth: 0 }}>CAPTURA / ESPERA HÁBIL (L-V)</div>}
                      {stageKey === 'en_transito' && (
                        <>
                          <div style={{ minWidth: 0 }}>SALIDA (1ER SCAN)</div>
                          <div style={{ minWidth: 0 }}>ACUMULADO HÁBIL / RUTA (L-V)</div>
                        </>
                      )}
                      {stageKey === 'recepcion' && (
                        <>
                          <div style={{ minWidth: 0 }}>SALIDA (1ER SCAN)</div>
                          <div style={{ minWidth: 0 }}>RECEPCIÓN (2DO SCAN)</div>
                          <div style={{ minWidth: 0 }}>CICLO HÁBIL TOTAL (L-V)</div>
                        </>
                      )}
                      {stageKey === 'cancelados' && (
                        <>
                          <div style={{ minWidth: 0 }}>MOTIVO CANCELACIÓN</div>
                          <div style={{ minWidth: 0 }}>CANCELADO POR / FECHA</div>
                        </>
                      )}
                      {showCostCol && stageKey !== 'cancelados' && <div style={{ minWidth: 0 }}>TOTAL FACTURABLE</div>}
                      {stageKey !== 'cancelados' && <div style={{ minWidth: 0, textAlign: 'left' }}>ESTATUS / ACCIONES</div>}
                    </div>

                    <div>
                      {loading ? (
                        <div style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8' }}>
                          <div className="spinner" style={{ width: 24, height: 24, border: '2px solid #ef4444', borderTopColor: 'transparent', borderRadius: '50%', margin: '0 auto 1rem' }} />
                          CARGANDO PEDIDOS DE PROCESOS EXTERNOS...
                        </div>
                      ) : displayedStageRecords.length === 0 ? (
                        <div style={{ padding: '3rem', textAlign: 'center', color: '#64748b', fontSize: '0.85rem', fontWeight: 800 }}>
                          NO HAY REGISTROS EN ESTA SUB-PESTAÑA PARA {SECTION_LABELS[activeSection] || activeSection}.
                        </div>
                      ) : (
                        displayedStageRecords.map(r => {
                          const isCancelled = r.status === 'CANCELADO'
                          const statusColor = isCancelled ? '#ef4444' : r.status === 'RECIBIDO' ? '#22c55e' : r.status === 'ENTREGADO_PROVEEDOR' ? '#f59e0b' : r.status === 'PENDIENTE_ASIGNACION' ? '#a855f7' : '#38bdf8'
                          const statusText = isCancelled
                            ? 'CANCELADO'
                            : r.status === 'RECIBIDO'
                              ? 'RECIBIDO'
                              : r.status === 'ENTREGADO_PROVEEDOR'
                                ? (isRecSection ? 'EN RUTA RECOLECCIÓN' : 'EN PROVEEDOR')
                                : r.status === 'PENDIENTE_ASIGNACION'
                                  ? 'PEND. ASIGNACIÓN'
                                  : 'POR ENTREGAR'

                          const rowSection = r.section || activeSection

                          // Hito 1 -> Hito 2 (o Hoy si aún no hay 1er Scan) en días hábiles L-V
                          const captureToFirstScanMs = calculateBusinessMs(r.created_at, r.fecha_salida || nowTick)
                          // Hito 1 -> Hoy (acumulado hábil para órdenes en tránsito antes del 2do Scan)
                          const accumulatedToNowMs = calculateBusinessMs(r.created_at || r.fecha_salida, nowTick)
                          // Hito 2 -> Hito 3 (o Hoy si aún no hay 2do Scan) en días hábiles L-V
                          const transitSinceFirstScanMs = r.fecha_salida ? calculateBusinessMs(r.fecha_salida, r.fecha_recepcion || nowTick) : null
                          // Hito 1 -> Hito 3 (ciclo hábil completo detenido al 2do Scan)
                          const totalCycleMs = (r.created_at && r.fecha_recepcion) ? calculateBusinessMs(r.created_at, r.fecha_recepcion) : null

                          const firstScanSla = getReactionSla(captureToFirstScanMs, rowSection, false)
                          const accumulatedSla = getReactionSla(accumulatedToNowMs, rowSection, false)
                          const completedCycleSla = getReactionSla(totalCycleMs, rowSection, true)

                          const isRowOverdue =
                            (stageKey === 'capturados' && firstScanSla.level === 'overdue') ||
                            (stageKey === 'en_transito' && accumulatedSla.level === 'overdue') ||
                            (stageKey === 'recepcion' && completedCycleSla.level === 'overdue')

                          const recMeta = isRecSection ? parseRecoleccionMeta(r) : null

                          return (
                            <div
                              key={r.id}
                              style={{
                                display: 'grid',
                                gridTemplateColumns: gridCols,
                                gap: '0.75rem',
                                padding: '0.85rem 1.25rem',
                                borderBottom: '1px solid rgba(255,255,255,0.04)',
                                borderLeft: isRowOverdue ? '3px solid #ef4444' : '3px solid transparent',
                                alignItems: 'center',
                                background: isCancelled ? 'rgba(239,68,68,0.03)' : isRowOverdue ? 'rgba(239,68,68,0.06)' : 'rgba(255,255,255,0.01)',
                                transition: 'background 0.15s',
                                opacity: isCancelled ? 0.78 : 1
                              }}
                              onMouseEnter={e => e.currentTarget.style.background = isCancelled ? 'rgba(239,68,68,0.06)' : isRowOverdue ? 'rgba(239,68,68,0.1)' : 'rgba(255,255,255,0.03)'}
                              onMouseLeave={e => e.currentTarget.style.background = isCancelled ? 'rgba(239,68,68,0.03)' : isRowOverdue ? 'rgba(239,68,68,0.06)' : 'rgba(255,255,255,0.01)'}
                            >
                              {/* Col 1: Pedido / Cliente / QR */}
                              <div style={{ minWidth: 0 }}>
                                <span style={{ fontSize: '0.9rem', color: isCancelled ? '#94a3b8' : '#38bdf8', fontWeight: 1000, background: isCancelled ? 'rgba(255,255,255,0.05)' : 'rgba(2,132,199,0.15)', border: isCancelled ? '1px solid rgba(255,255,255,0.1)' : '1px solid rgba(2,132,199,0.3)', padding: '0.18rem 0.5rem', borderRadius: '0.45rem', textDecoration: isCancelled ? 'line-through' : 'none', display: 'inline-block', fontFamily: 'monospace' }}>
                                  #{r.pedido_num}
                                </span>
                                <div style={{ fontSize: '0.68rem', color: '#e2e8f0', fontWeight: 800, marginTop: '0.25rem', wordBreak: 'break-word', lineHeight: 1.25 }}>
                                  {r.cliente}
                                </div>
                                <div style={{ fontSize: '0.6rem', color: '#64748b', fontWeight: 800, marginTop: '0.15rem', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                                  {r.id}
                                </div>
                              </div>

                              {/* Col 2: Proveedor / # Cotización */}
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontSize: '0.78rem', color: r.proveedor_nombre ? 'white' : '#64748b', fontWeight: 900, textTransform: 'uppercase', wordBreak: 'break-word', lineHeight: 1.25 }}>
                                  {recMeta?.proveedor || r.proveedor_nombre || 'SIN ASIGNAR'}
                                </div>
                                {recMeta?.numero_cotizacion && (
                                  <span style={{ display: 'inline-block', marginTop: '0.25rem', fontSize: '0.62rem', fontWeight: 900, color: '#34d399', background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', padding: '0.1rem 0.45rem', borderRadius: '0.35rem', fontFamily: 'monospace' }}>
                                    COT: {recMeta.numero_cotizacion}
                                  </span>
                                )}
                              </div>

                              {/* Col 3: Proceso / Piezas / Método de Pago */}
                              <div style={{ minWidth: 0, paddingRight: '0.25rem' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                  <span style={{ fontSize: '0.78rem', color: '#e2e8f0', fontWeight: 900, textTransform: 'uppercase', wordBreak: 'break-word', lineHeight: 1.3 }}>
                                    {r.proceso_nombre}
                                  </span>
                                  {!isRecSection && (
                                    <span style={{ fontSize: '0.65rem', color: '#38bdf8', background: 'rgba(56,189,248,0.12)', padding: '0.1rem 0.45rem', borderRadius: '0.35rem', fontWeight: 1000, whiteSpace: 'nowrap' }}>
                                      {r.total_piezas} PZ
                                    </span>
                                  )}
                                  {recMeta?.origen_seccion && (
                                    <span style={{ fontSize: '0.6rem', color: '#c084fc', background: 'rgba(139,92,246,0.15)', border: '1px solid rgba(139,92,246,0.35)', padding: '0.1rem 0.45rem', borderRadius: '0.35rem', fontWeight: 900 }}>
                                      DESDE {SECTION_LABELS[recMeta.origen_seccion] || recMeta.origen_seccion}
                                    </span>
                                  )}
                                </div>
                                {r.observaciones && (
                                  <div style={{ fontSize: '0.68rem', color: isRecSection ? '#6ee7b7' : '#38bdf8', fontWeight: 800, marginTop: '4px', wordBreak: 'break-word', lineHeight: 1.25 }}>
                                    {isRecSection ? 'Pago/Obs: ' : 'Obs: '}{r.observaciones}
                                  </div>
                                )}
                              </div>

                              {/* Stage-specific columns */}
                              {stageKey === 'capturados' && (
                                <div style={{ minWidth: 0 }}>
                                  <div style={{ fontSize: '0.66rem', color: '#94a3b8', fontWeight: 800 }}>
                                    {r.created_at ? new Date(r.created_at).toLocaleString('es-MX', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'}
                                  </div>
                                  <div style={{ marginTop: '0.25rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem', padding: '0.2rem 0.5rem', borderRadius: '0.45rem', background: firstScanSla.bg, border: `1px solid ${firstScanSla.border}`, color: firstScanSla.color, fontSize: '0.64rem', fontWeight: 1000 }}>
                                    <Clock size={12} /> {formatBusinessDuration(captureToFirstScanMs)} · {firstScanSla.label}
                                  </div>
                                  <div style={{ fontSize: '0.58rem', color: firstScanSla.level === 'overdue' ? '#f87171' : '#64748b', fontWeight: 800, marginTop: '2px', textTransform: 'uppercase' }}>
                                    SIN 1ER ESCANEO DE LOGÍSTICA
                                  </div>
                                </div>
                              )}

                              {stageKey === 'en_transito' && (
                                <>
                                  <div style={{ minWidth: 0 }}>
                                    <div style={{ fontSize: '0.72rem', color: '#f59e0b', fontWeight: 900 }}>
                                      {r.fecha_salida ? new Date(r.fecha_salida).toLocaleString('es-MX', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'}
                                    </div>
                                    <div style={{ fontSize: '0.62rem', color: '#94a3b8', fontWeight: 800, textTransform: 'uppercase', marginTop: '2px' }}>
                                      {r.user_salida || '—'}
                                    </div>
                                    {captureToFirstScanMs !== null && (
                                      <div style={{ fontSize: '0.6rem', color: '#94a3b8', fontWeight: 800, marginTop: '2px' }}>
                                        Captura → 1er Scan: <b style={{ color: '#e2e8f0' }}>{formatBusinessDuration(captureToFirstScanMs)}</b>
                                      </div>
                                    )}
                                  </div>

                                  <div style={{ minWidth: 0 }}>
                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', padding: '0.22rem 0.55rem', borderRadius: '0.45rem', background: accumulatedSla.bg, border: `1px solid ${accumulatedSla.border}`, color: accumulatedSla.color, fontSize: '0.66rem', fontWeight: 1000 }}>
                                      <Clock size={12} /> {formatBusinessDuration(accumulatedToNowMs)} · {accumulatedSla.label}
                                    </div>
                                    <div style={{ fontSize: '0.6rem', color: '#94a3b8', fontWeight: 800, marginTop: '3px' }}>
                                      Desde 1er Scan: <b style={{ color: '#e2e8f0' }}>{formatBusinessDuration(transitSinceFirstScanMs)}</b>
                                    </div>
                                  </div>
                                </>
                              )}

                              {stageKey === 'recepcion' && (
                                <>
                                  <div style={{ minWidth: 0, fontSize: '0.72rem', color: '#f59e0b', fontWeight: 900 }}>
                                    {r.fecha_salida ? new Date(r.fecha_salida).toLocaleString('es-MX', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'}
                                  </div>

                                  <div style={{ minWidth: 0 }}>
                                    <div style={{ fontSize: '0.72rem', color: '#22c55e', fontWeight: 900 }}>
                                      {r.fecha_recepcion ? new Date(r.fecha_recepcion).toLocaleString('es-MX', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'}
                                    </div>
                                    <div style={{ fontSize: '0.62rem', color: '#cbd5e1', fontWeight: 800, textTransform: 'uppercase', marginTop: '2px' }}>
                                      {r.user_recepcion || '—'}
                                    </div>
                                  </div>

                                  <div style={{ minWidth: 0, fontSize: '0.64rem', fontWeight: 900, lineHeight: 1.4 }}>
                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.18rem 0.5rem', borderRadius: '0.4rem', background: completedCycleSla.bg, border: `1px solid ${completedCycleSla.border}`, color: completedCycleSla.color, marginBottom: '3px' }}>
                                      <Clock size={11} /> {formatBusinessDuration(totalCycleMs)} · {completedCycleSla.label}
                                    </div>
                                    <div style={{ color: '#94a3b8', fontSize: '0.6rem' }}>
                                      Captura→1er: <b style={{ color: '#e2e8f0' }}>{formatBusinessDuration(captureToFirstScanMs)}</b>
                                    </div>
                                    <div style={{ color: '#94a3b8', fontSize: '0.6rem' }}>
                                      1er→2do: <b style={{ color: '#e2e8f0' }}>{formatBusinessDuration(transitSinceFirstScanMs)}</b>
                                    </div>
                                  </div>
                                </>
                              )}

                              {stageKey === 'cancelados' && (
                                <>
                                  <div style={{ minWidth: 0, fontSize: '0.72rem', color: '#f87171', fontWeight: 800, wordBreak: 'break-word' }}>
                                    {r.motivo_cancelacion || 'Sin motivo especificado'}
                                  </div>
                                  <div style={{ minWidth: 0, fontSize: '0.68rem', color: '#94a3b8', fontWeight: 800 }}>
                                    <div style={{ textTransform: 'uppercase', color: '#e2e8f0' }}>{r.cancelled_by || '—'}</div>
                                    <div>{r.cancelled_at ? new Date(r.cancelled_at).toLocaleString('es-MX') : '—'}</div>
                                  </div>
                                </>
                              )}

                              {/* Costo (Solo si tiene permisos y no es RECOLECCIÓN) */}
                              {showCostCol && stageKey !== 'cancelados' && (
                                <div style={{ minWidth: 0, fontSize: '0.82rem', color: isCancelled ? '#94a3b8' : '#22c55e', fontWeight: 1000, textDecoration: isCancelled ? 'line-through' : 'none' }}>
                                  ${(r.total_cost || 0).toLocaleString('es-MX', { minimumFractionDigits: 2 })}
                                </div>
                              )}

                              {/* Estatus & Actions */}
                              {stageKey !== 'cancelados' && (
                                <div style={{ minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-start', gap: '0.5rem', flexWrap: 'wrap' }}>
                                  <span style={{
                                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: '0.28rem 0.55rem', borderRadius: '0.5rem',
                                    background: `${statusColor}15`, color: statusColor, border: `1px solid ${statusColor}30`,
                                    fontSize: '0.6rem', fontWeight: 1000, textTransform: 'uppercase', whiteSpace: 'nowrap'
                                  }}>
                                    {statusText}
                                  </span>

                                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexShrink: 0 }}>
                                    {/* Botón Programar Ruta / Alerta a Logística desde ARREGLOS, SERIGRAFÍA y BORDADO */}
                                    {!isRecSection && !isCancelled && r.status !== 'RECIBIDO' && (
                                      <button
                                        onClick={() => handleOpenLogisticsModal(r)}
                                        title="PROGRAMAR RUTA / ALERTA A LOGÍSTICA (ENTREGA O RECOLECCIÓN)"
                                        style={{
                                          background: 'rgba(16,185,129,0.16)',
                                          border: '1px solid rgba(16,185,129,0.4)',
                                          color: '#34d399',
                                          borderRadius: '0.5rem',
                                          padding: '0.42rem 0.55rem',
                                          cursor: 'pointer',
                                          display: 'flex',
                                          alignItems: 'center',
                                          gap: '0.3rem',
                                          fontSize: '0.62rem',
                                          fontWeight: 1000,
                                          textTransform: 'uppercase',
                                          transition: 'all 0.2s',
                                          flexShrink: 0
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = 'rgba(16,185,129,0.32)'}
                                        onMouseLeave={e => e.currentTarget.style.background = 'rgba(16,185,129,0.16)'}
                                      >
                                        <Truck size={14} /> RUTA
                                      </button>
                                    )}

                                    {/* Botón de Cancelación (X) */}
                                    {!isCancelled && r.status !== 'RECIBIDO' && (
                                      <button
                                        onClick={() => handleOpenCancelModal(r)}
                                        title="CANCELAR PROCESO"
                                        style={{
                                          background: 'rgba(239,68,68,0.15)',
                                          border: '1px solid rgba(239,68,68,0.3)',
                                          color: '#ef4444',
                                          borderRadius: '0.5rem',
                                          padding: '0.45rem',
                                          cursor: 'pointer',
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'center',
                                          transition: 'all 0.2s',
                                          flexShrink: 0
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = 'rgba(239,68,68,0.3)'}
                                        onMouseLeave={e => e.currentTarget.style.background = 'rgba(239,68,68,0.15)'}
                                      >
                                        <X size={15} />
                                      </button>
                                    )}

                                    {/* Botón de Impresión */}
                                    <button
                                      onClick={() => handlePrinterClick(r)}
                                      title={(r.status === 'PENDIENTE_ASIGNACION' || !r.proveedor_nombre) ? 'Requiere asignación de proveedor/costo por autorizador para imprimir' : 'IMPRIMIR ETIQUETA QR'}
                                      style={{
                                        background: (r.status === 'PENDIENTE_ASIGNACION' || !r.proveedor_nombre || isCancelled) ? 'rgba(255,255,255,0.02)' : 'rgba(255,255,255,0.08)',
                                        border: '1px solid rgba(255,255,255,0.1)',
                                        color: (r.status === 'PENDIENTE_ASIGNACION' || !r.proveedor_nombre || isCancelled) ? '#475569' : '#e2e8f0',
                                        borderRadius: '0.5rem',
                                        padding: '0.45rem',
                                        cursor: (r.status === 'PENDIENTE_ASIGNACION' || !r.proveedor_nombre || isCancelled) ? 'not-allowed' : 'pointer',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        transition: 'all 0.2s',
                                        flexShrink: 0
                                      }}
                                      onMouseEnter={e => {
                                        if (r.status !== 'PENDIENTE_ASIGNACION' && r.proveedor_nombre && !isCancelled) {
                                          e.currentTarget.style.background = 'rgba(255,255,255,0.18)'
                                        }
                                      }}
                                      onMouseLeave={e => {
                                        if (r.status !== 'PENDIENTE_ASIGNACION' && r.proveedor_nombre && !isCancelled) {
                                          e.currentTarget.style.background = 'rgba(255,255,255,0.08)'
                                        }
                                      }}
                                    >
                                      <Printer size={15} />
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )
                        })
                      )}
                    </div>
                  </div>
                </div>
              )
            })()}

            {/* Table Bottom Footer Summary */}
            {displayedStageRecords.length > 0 && (
              <div style={{
                padding: '0.85rem 1.25rem', background: '#0b1120', borderTop: '2px solid rgba(14,165,233,0.4)',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem',
                fontSize: '0.72rem', fontWeight: 900, color: '#94a3b8', position: 'sticky', bottom: 0, zIndex: 10
              }}>
                <div>
                  MOSTRANDO <b style={{ color: 'white' }}>{displayedStageRecords.length} EN SUB-PESTAÑA</b> (DE {records.length} TOTALES EN <b style={{ color: '#38bdf8' }}>{SECTION_LABELS[activeSection] || activeSection}</b>)
                </div>
                <div style={{ display: 'flex', gap: '1.5rem', alignItems: 'center' }}>
                  {activeSection !== 'RECOLECCION' && (
                    <span>TOTAL PIEZAS ACTIVAS: <b style={{ color: '#38bdf8' }}>{totalPiecesCount.toLocaleString()} PZ</b></span>
                  )}
                  {canSeeCosts && activeSection !== 'RECOLECCION' && (
                    <span>TOTAL FACTURABLE: <b style={{ color: '#4ade80' }}>${totalCostSum.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></span>
                  )}
                </div>
              </div>
            )}
          </div>

        </div>
      )}

      {/* ─── PESTAÑA 3: BUZÓN DE NOTIFICACIONES ─── */}
      {moduleTab === 'inbox' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
            <h3 style={{ fontSize: '1.1rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <Bell size={20} color="#f59e0b" />
              BUZÓN DE NOTIFICACIONES
              {notifications.length > 0 && (
                <span style={{ background: '#ef4444', color: 'white', borderRadius: '999px', fontSize: '0.65rem', padding: '2px 8px', fontWeight: 900 }}>
                  {notifications.length} NUEVO{notifications.length > 1 ? 'S' : ''}
                </span>
              )}
            </h3>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              {['ALL', 'ASIGNACION_PENDIENTE', 'LISTO_PARA_IMPRIMIR', 'ALERTA_LOGISTICA'].map(f => (
                <button key={f} onClick={() => setInboxFilter(f)}
                  style={{
                    padding: '0.4rem 0.875rem', borderRadius: '0.75rem', border: 'none',
                    background: inboxFilter === f
                      ? (f === 'ALERTA_LOGISTICA' ? 'rgba(16,185,129,0.2)' : 'rgba(245,158,11,0.15)')
                      : 'rgba(255,255,255,0.05)',
                    color: inboxFilter === f
                      ? (f === 'ALERTA_LOGISTICA' ? '#34d399' : '#fbbf24')
                      : '#64748b',
                    fontWeight: 900, fontSize: '0.65rem', textTransform: 'uppercase', cursor: 'pointer'
                  }}>
                  {f === 'ALL' ? 'TODOS' : f === 'ASIGNACION_PENDIENTE' ? 'PEND. ASIGNACIÓN' : f === 'LISTO_PARA_IMPRIMIR' ? 'LISTO IMPRIMIR' : '🚚 RUTAS LOGÍSTICA'}
                </button>
              ))}
            </div>
          </div>

          {notifications.length === 0 ? (
            <div style={{
              padding: '3rem', textAlign: 'center',
              background: 'rgba(255,255,255,0.02)', border: '1px solid rgba(255,255,255,0.06)',
              borderRadius: '1.5rem', color: '#475569'
            }}>
              <Bell size={40} style={{ opacity: 0.3, marginBottom: '0.75rem' }} />
              <p style={{ fontWeight: 700, fontSize: '0.85rem', textTransform: 'uppercase' }}>BUZÓN VACÍO — Sin notificaciones pendientes</p>
              <p style={{ fontSize: '0.7rem', marginTop: '0.25rem' }}>
                {canAuthorize
                  ? 'Aquí aparecerán los pedidos de Serigrafía/Bordado que requieren asignación y alertas de rutas logísticas.'
                  : 'Aquí aparecerán las notificaciones de pedidos listos para imprimir y alertas de rutas logísticas.'}
              </p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {notifications
                .filter(n => inboxFilter === 'ALL' || n.type === inboxFilter)
                .map(notif => {
                  const isLogisticsAlert = notif.type === 'ALERTA_LOGISTICA'
                  const isPendingAssign = notif.type === 'ASIGNACION_PENDIENTE'
                  return (
                  <div key={notif.firestoreId} style={{
                    background: isLogisticsAlert ? 'rgba(16,185,129,0.07)' : isPendingAssign ? 'rgba(245,158,11,0.06)' : 'rgba(34,197,94,0.06)',
                    border: `1px solid ${isLogisticsAlert ? 'rgba(16,185,129,0.35)' : isPendingAssign ? 'rgba(245,158,11,0.25)' : 'rgba(34,197,94,0.25)'}`,
                    borderRadius: '1.25rem', padding: '1.25rem',
                    display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap'
                  }}>
                    <div style={{
                      width: 40, height: 40, borderRadius: '50%', flexShrink: 0,
                      background: isLogisticsAlert ? 'rgba(16,185,129,0.2)' : isPendingAssign ? 'rgba(245,158,11,0.2)' : 'rgba(34,197,94,0.2)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center'
                    }}>
                      {isLogisticsAlert ? <Truck size={18} color="#10b981" /> : isPendingAssign ? <Clock size={18} color="#f59e0b" /> : <CheckCircle size={18} color="#22c55e" />}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <p style={{ fontWeight: 900, color: 'white', fontSize: '0.85rem', textTransform: 'uppercase' }}>
                        {isLogisticsAlert
                          ? `🚚 ALERTA LOGÍSTICA: ${
                              notif.origin_section === 'INC'
                                ? (notif.route_type === 'ENTREGA' ? 'ENTREGA LOCAL A CLIENTE' : 'RECOLECCIÓN CON CLIENTE')
                                : (notif.route_type === 'ENTREGA' ? 'ENTREGA A PROVEEDOR' : 'RECOLECCIÓN CON PROVEEDOR')
                            } (${SECTION_LABELS[notif.origin_section] || notif.origin_section || 'PROCESO'})`
                          : isPendingAssign
                            ? '🕐 PENDIENTE DE ASIGNACIÓN'
                            : '✅ LISTO PARA IMPRIMIR'}
                      </p>
                      <p style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                        📦 Pedido #{notif.pedido_num} · {notif.cliente} · {SECTION_LABELS[notif.section] || notif.section} {notif.record_id ? `· ${notif.record_id}` : ''}
                      </p>
                      <p style={{ fontSize: '0.7rem', color: '#64748b', marginTop: '0.1rem' }}>
                        {notif.proceso_nombre}{notif.total_piezas ? ` · ${notif.total_piezas} pz` : ''}
                        {notif.proveedor_nombre && ` · Proveedor: ${notif.proveedor_nombre}`}
                      </p>
                      {notif.observaciones && (
                        <p style={{ fontSize: '0.68rem', color: '#6ee7b7', marginTop: '0.15rem', fontWeight: 700 }}>
                          Obs / Ruta: {notif.observaciones}
                        </p>
                      )}
                      <p style={{ fontSize: '0.65rem', color: '#475569', marginTop: '0.1rem' }}>
                        Registrado por {notif.created_by_name} · {notif.created_at ? new Date(notif.created_at).toLocaleString('es-MX') : ''}
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: '0.5rem', flexShrink: 0, flexWrap: 'wrap' }}>
                      {/* Designador: assign supplier */}
                      {isPendingAssign && canAuthorize && (
                        <button
                          onClick={() => { setSelectedNotification(notif); setAssignProveedor(''); setAssignCostoPorPrenda(''); setShowAssignModal(true); }}
                          style={{
                            padding: '0.5rem 1rem', borderRadius: '0.75rem', border: 'none',
                            background: 'rgba(245,158,11,0.15)', color: '#fbbf24',
                            fontWeight: 900, fontSize: '0.7rem', textTransform: 'uppercase', cursor: 'pointer'
                          }}>
                          🔐 ASIGNAR PROVEEDOR
                        </button>
                      )}
                      {/* Alerta logística: ir directo a RECOLECCIÓN o imprimir etiqueta de ruta */}
                      {isLogisticsAlert && (
                        <>
                          <button
                            onClick={() => {
                              setActiveSection('RECOLECCION')
                              setModuleTab('monitor')
                              setShowCancelledOnly(false)
                              setMonitorStageTab('capturados')
                            }}
                            style={{
                              padding: '0.5rem 0.9rem', borderRadius: '0.75rem', border: 'none',
                              background: 'rgba(16,185,129,0.2)', color: '#34d399',
                              fontWeight: 900, fontSize: '0.7rem', textTransform: 'uppercase', cursor: 'pointer'
                            }}>
                            ➡️ VER EN RECOLECCIÓN
                          </button>
                          <button
                            onClick={() => {
                              const rec = {
                                id: notif.record_id,
                                pedido_num: notif.pedido_num,
                                cliente: notif.cliente,
                                proceso_nombre: notif.proceso_nombre,
                                proveedor_nombre: notif.proveedor_nombre,
                                total_piezas: notif.total_piezas || 0,
                                observaciones: notif.observaciones || '',
                                section: 'RECOLECCION',
                                created_at: notif.created_at || new Date().toISOString()
                              }
                              setPendingPrintRecord(rec)
                              setBoxCount(1)
                              setShowBoxModal(true)
                            }}
                            style={{
                              padding: '0.5rem 0.9rem', borderRadius: '0.75rem', border: 'none',
                              background: 'rgba(59,130,246,0.18)', color: '#60a5fa',
                              fontWeight: 900, fontSize: '0.7rem', textTransform: 'uppercase', cursor: 'pointer'
                            }}>
                            🖨️ ETIQUETA
                          </button>
                        </>
                      )}
                      {/* Operator: print label from completed notification */}
                      {notif.type === 'LISTO_PARA_IMPRIMIR' && (
                        <button
                          onClick={() => {
                            const rec = records.find(r => r.id === notif.record_id) || { id: notif.record_id, pedido_num: notif.pedido_num, cliente: notif.cliente, proceso_nombre: notif.proceso_nombre, proveedor_nombre: notif.proveedor_nombre, total_piezas: notif.total_piezas, section: notif.section, created_at: new Date().toISOString() }
                            setPendingPrintRecord(rec)
                            setBoxCount(1)
                            setShowBoxModal(true)
                          }}
                          style={{
                            padding: '0.5rem 1rem', borderRadius: '0.75rem', border: 'none',
                            background: 'rgba(34,197,94,0.15)', color: '#4ade80',
                            fontWeight: 900, fontSize: '0.7rem', textTransform: 'uppercase', cursor: 'pointer'
                          }}>
                          🖨️ IMPRIMIR ETIQUETA
                        </button>
                      )}
                      {/* Mark as read */}
                      <button
                        onClick={async () => {
                          await updateDoc(doc(db, 'external_process_notifications', notif.firestoreId), { read: true, resolved_at: new Date().toISOString() })
                        }}
                        title="Marcar como atendida / leída"
                        style={{
                          padding: '0.5rem', borderRadius: '0.75rem', border: 'none',
                          background: 'rgba(255,255,255,0.05)', color: '#64748b', cursor: 'pointer'
                        }}>
                        <X size={14} />
                      </button>
                    </div>
                  </div>
                )})}
            </div>
          )}
        </div>
      )}

      {/* ─── MODAL: ASIGNACIÓN DE PROVEEDOR (Designador) ─── */}
      {showAssignModal && selectedNotification && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(12px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 150, padding: '1rem'
        }}>
          <div style={{
            background: '#0f172a', border: '2px solid #f59e0b', borderRadius: '1.5rem', padding: '2rem', width: '100%', maxWidth: '440px',
            boxShadow: '0 25px 50px -12px rgba(245,158,11,0.4)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
              <h3 style={{ fontSize: '1.1rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                🔐 ASIGNACIÓN DE PROVEEDOR
              </h3>
              <button onClick={() => setShowAssignModal(false)} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer' }}><X size={20} /></button>
            </div>

            <div style={{ background: 'rgba(255,255,255,0.04)', borderRadius: '1rem', padding: '0.875rem', marginBottom: '1.25rem', fontSize: '0.78rem', color: '#94a3b8' }}>
              <p><strong style={{ color: 'white' }}>Pedido:</strong> #{selectedNotification.pedido_num} — {selectedNotification.cliente}</p>
              <p style={{ marginTop: '0.3rem' }}><strong style={{ color: 'white' }}>Proceso(s):</strong> {selectedNotification.proceso_nombre}</p>
              <p style={{ marginTop: '0.3rem' }}><strong style={{ color: 'white' }}>Total piezas:</strong> {selectedNotification.total_piezas} pz</p>
              <p style={{ marginTop: '0.3rem' }}><strong style={{ color: 'white' }}>Sección:</strong> {selectedNotification.section}</p>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.875rem' }}>
              <div>
                <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                  PROVEEDOR ASIGNADO *
                </label>
                <select
                  value={assignProveedor}
                  onChange={e => setAssignProveedor(e.target.value)}
                  style={{ width: '100%', background: '#0b0e14', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none', cursor: 'pointer' }}>
                  <option value="">SELECCIONAR PROVEEDOR...</option>
                  {suppliers.map(s => <option key={s.id} value={s.name}>{s.name}</option>)}
                </select>
              </div>

              <div>
                <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                  COSTO POR PRENDA (MXN) *
                </label>
                <input
                  type="number" min="0" step="0.01"
                  placeholder="Ej: 12.50"
                  value={assignCostoPorPrenda}
                  onChange={e => setAssignCostoPorPrenda(e.target.value)}
                  style={{ width: '100%', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none' }}
                />
              </div>

              {assignCostoPorPrenda && !isNaN(parseFloat(assignCostoPorPrenda)) && (
                <div style={{ padding: '0.75rem', borderRadius: '0.75rem', background: 'rgba(34,197,94,0.08)', border: '1px solid rgba(34,197,94,0.2)', textAlign: 'center' }}>
                  <span style={{ fontSize: '0.85rem', fontWeight: 1000, color: '#4ade80' }}>
                    TOTAL: ${(parseFloat(assignCostoPorPrenda) * (selectedNotification.total_piezas || 0)).toLocaleString('es-MX', { minimumFractionDigits: 2 })} MXN
                  </span>
                  <span style={{ fontSize: '0.7rem', color: '#64748b', display: 'block', marginTop: '0.15rem' }}>
                    ({assignCostoPorPrenda} × {selectedNotification.total_piezas} pz)
                  </span>
                </div>
              )}

              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.25rem' }}>
                <button onClick={() => setShowAssignModal(false)}
                  style={{ flex: 1, padding: '0.75rem', borderRadius: '0.75rem', background: 'rgba(255,255,255,0.05)', color: '#94a3b8', fontWeight: 900, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}>
                  CANCELAR
                </button>
                <button onClick={handleAssignAuthorization} disabled={assignSaving || !assignProveedor}
                  style={{
                    flex: 2, padding: '0.75rem', borderRadius: '0.75rem', border: 'none', cursor: assignSaving ? 'wait' : 'pointer',
                    background: assignProveedor ? 'linear-gradient(135deg,#f59e0b,#d97706)' : 'rgba(255,255,255,0.05)',
                    color: assignProveedor ? 'white' : '#475569', fontWeight: 1000, fontSize: '0.85rem', textTransform: 'uppercase'
                  }}>
                  {assignSaving ? '⏳ GUARDANDO...' : '✅ CONFIRMAR ASIGNACIÓN'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ─── MODAL: PROGRAMAR RUTA / ALERTA A LOGÍSTICA (DESDE ARREGLOS / SERIGRAFÍA / BORDADO) ─── */}
      {showLogisticsModal && logisticsSourceRecord && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(12px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 165, padding: '1rem'
        }}>
          <div style={{
            background: '#0f172a', border: '2px solid #10b981', borderRadius: '1.5rem', padding: '2rem', width: '100%', maxWidth: '480px',
            boxShadow: '0 25px 50px -12px rgba(16,185,129,0.4)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
              <h3 style={{ fontSize: '1.05rem', fontWeight: 1000, color: '#34d399', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Truck size={20} color="#10b981" /> PROGRAMAR RUTA DE LOGÍSTICA
              </h3>
              <button onClick={() => { setShowLogisticsModal(false); setLogisticsSourceRecord(null); setLogisticsCreatedRoute(null); }} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer' }}>
                <X size={20} />
              </button>
            </div>

            <div style={{ background: 'rgba(255,255,255,0.04)', borderRadius: '1rem', padding: '0.875rem', marginBottom: '1.25rem', fontSize: '0.78rem', color: '#94a3b8' }}>
              <p><strong style={{ color: 'white' }}>Origen:</strong> {SECTION_LABELS[logisticsSourceRecord.section] || logisticsSourceRecord.section} ({logisticsSourceRecord.id})</p>
              <p style={{ marginTop: '0.25rem' }}><strong style={{ color: 'white' }}>Pedido / Cliente:</strong> #{logisticsSourceRecord.pedido_num} — {logisticsSourceRecord.cliente}</p>
              <p style={{ marginTop: '0.25rem' }}><strong style={{ color: 'white' }}>Proceso(s):</strong> {logisticsSourceRecord.proceso_nombre} ({logisticsSourceRecord.total_piezas} PZ)</p>
            </div>

            {logisticsCreatedRoute ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div style={{ padding: '1rem', borderRadius: '1rem', background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.4)', color: '#6ee7b7', fontSize: '0.82rem', fontWeight: 900 }}>
                  ✅ Ruta programada y alerta enviada a Logística ({logisticsCreatedRoute.id}). Ya aparece en RECOLECCIÓN y en el Buzón de Logística.
                </div>
                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => {
                      const created = logisticsCreatedRoute
                      setShowLogisticsModal(false)
                      setLogisticsSourceRecord(null)
                      setLogisticsCreatedRoute(null)
                      setPendingPrintRecord(created)
                      setBoxCount(1)
                      setShowBoxModal(true)
                    }}
                    style={{
                      flex: 1, padding: '0.75rem', borderRadius: '0.75rem', border: 'none', cursor: 'pointer',
                      background: 'linear-gradient(135deg,#3b82f6,#1d4ed8)', color: 'white', fontWeight: 1000, fontSize: '0.8rem', textTransform: 'uppercase'
                    }}
                  >
                    🖨️ IMPRIMIR ETIQUETA RUTA
                  </button>
                  {canSeeRecoleccion && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowLogisticsModal(false)
                        setLogisticsSourceRecord(null)
                        setLogisticsCreatedRoute(null)
                        setActiveSection('RECOLECCION')
                        setModuleTab('monitor')
                        setShowCancelledOnly(false)
                        setMonitorStageTab('capturados')
                      }}
                      style={{
                        flex: 1, padding: '0.75rem', borderRadius: '0.75rem', border: 'none', cursor: 'pointer',
                        background: 'linear-gradient(135deg,#10b981,#047857)', color: 'white', fontWeight: 1000, fontSize: '0.8rem', textTransform: 'uppercase'
                      }}
                    >
                      ➡️ IR A RECOLECCIÓN
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>
                    TIPO DE RUTA PARA LOGÍSTICA *
                  </label>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.6rem' }}>
                    {[
                      { id: 'ENTREGA', label: '📦 ENTREGA A PROVEEDOR', desc: 'Llevar material al taller' },
                      { id: 'RECOLECCION', label: '🚚 RECOGER CON PROVEEDOR', desc: 'Recolectar pedido terminado' }
                    ].map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setLogisticsRouteType(opt.id)}
                        style={{
                          padding: '0.75rem', borderRadius: '0.75rem', cursor: 'pointer', textAlign: 'left',
                          background: logisticsRouteType === opt.id ? 'rgba(16,185,129,0.2)' : 'rgba(255,255,255,0.04)',
                          border: `1.5px solid ${logisticsRouteType === opt.id ? '#10b981' : 'rgba(255,255,255,0.1)'}`,
                          color: logisticsRouteType === opt.id ? 'white' : '#94a3b8'
                        }}
                      >
                        <div style={{ fontSize: '0.72rem', fontWeight: 1000 }}>{opt.label}</div>
                        <div style={{ fontSize: '0.62rem', color: logisticsRouteType === opt.id ? '#6ee7b7' : '#64748b', marginTop: '0.15rem' }}>{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    PROVEEDOR / DESTINO *
                  </label>
                  <input
                    type="text"
                    value={logisticsSupplier}
                    onChange={e => setLogisticsSupplier(e.target.value)}
                    placeholder="Nombre del proveedor o taller..."
                    style={{
                      width: '100%', background: 'rgba(2,6,23,0.9)', border: '1px solid rgba(16,185,129,0.35)', borderRadius: '0.75rem',
                      padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem', outline: 'none'
                    }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                    INSTRUCCIONES / NOTAS PARA LOGÍSTICA (HORARIO, PAGO, CONTACTO)
                  </label>
                  <textarea
                    rows="3"
                    maxLength={250}
                    value={logisticsNotes}
                    onChange={e => setLogisticsNotes(e.target.value.slice(0, 250))}
                    placeholder="Ej: Recoger a partir de las 3pm, preguntar por encargado, pago en efectivo..."
                    style={{
                      width: '100%', background: 'rgba(2,6,23,0.9)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '0.75rem',
                      padding: '0.65rem 0.875rem', color: 'white', fontWeight: 700, fontSize: '0.82rem', outline: 'none', resize: 'vertical'
                    }}
                  />
                </div>

                <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.25rem' }}>
                  <button
                    type="button"
                    onClick={() => { setShowLogisticsModal(false); setLogisticsSourceRecord(null); }}
                    style={{ flex: 1, padding: '0.75rem', borderRadius: '0.75rem', background: 'rgba(255,255,255,0.05)', color: '#94a3b8', fontWeight: 900, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}
                  >
                    CANCELAR
                  </button>
                  <button
                    type="button"
                    onClick={handleCreateLogisticsRoute}
                    disabled={logisticsSaving || !logisticsSupplier.trim()}
                    style={{
                      flex: 2, padding: '0.75rem', borderRadius: '0.75rem', border: 'none',
                      cursor: (logisticsSaving || !logisticsSupplier.trim()) ? 'not-allowed' : 'pointer',
                      background: logisticsSupplier.trim() ? 'linear-gradient(135deg,#10b981,#047857)' : 'rgba(255,255,255,0.05)',
                      color: logisticsSupplier.trim() ? 'white' : '#475569', fontWeight: 1000, fontSize: '0.82rem', textTransform: 'uppercase',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem'
                    }}
                  >
                    <Send size={15} /> {logisticsSaving ? 'PROGRAMANDO...' : 'ENVIAR ALERTA A LOGÍSTICA'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ─── MODAL: CANCELACIÓN OBLIGATORIA CON MOTIVO ─── */}
      {showCancelModal && pendingCancelRecord && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(12px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 160, padding: '1rem'
        }}>
          <div style={{
            background: '#0f172a', border: '2px solid #ef4444', borderRadius: '1.5rem', padding: '2rem', width: '100%', maxWidth: '440px',
            boxShadow: '0 25px 50px -12px rgba(239,68,68,0.4)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
              <h3 style={{ fontSize: '1.1rem', fontWeight: 1000, color: '#f87171', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <AlertTriangle size={20} color="#ef4444" /> CANCELACIÓN DE PROCESO
              </h3>
              <button onClick={() => { setShowCancelModal(false); setPendingCancelRecord(null); }} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer' }}>
                <X size={20} />
              </button>
            </div>

            <div style={{ background: 'rgba(255,255,255,0.04)', borderRadius: '1rem', padding: '0.875rem', marginBottom: '1.25rem', fontSize: '0.78rem', color: '#94a3b8' }}>
              <p><strong style={{ color: 'white' }}>Pedido:</strong> #{pendingCancelRecord.pedido_num} — {pendingCancelRecord.cliente}</p>
              <p style={{ marginTop: '0.3rem' }}><strong style={{ color: 'white' }}>Proceso(s):</strong> {pendingCancelRecord.proceso_nombre}</p>
              <p style={{ marginTop: '0.3rem' }}><strong style={{ color: 'white' }}>Piezas:</strong> {pendingCancelRecord.total_piezas} PZ</p>
              <p style={{ marginTop: '0.3rem' }}><strong style={{ color: 'white' }}>Proveedor:</strong> {pendingCancelRecord.proveedor_nombre || 'Sin asignar'}</p>
            </div>

            {cancelError && (
              <div style={{
                padding: '0.75rem', borderRadius: '0.75rem', marginBottom: '1rem',
                fontSize: '0.78rem', fontWeight: 900, background: 'rgba(239,68,68,0.15)',
                border: '1px solid rgba(239,68,68,0.3)', color: '#f87171'
              }}>
                {cancelError}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.875rem' }}>
              <div>
                <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                  MOTIVO DE LA CANCELACIÓN (OBLIGATORIO) *
                </label>
                <textarea
                  rows="3"
                  placeholder="Ingrese obligatoriamente la razón detallada de la cancelación..."
                  value={cancelReason}
                  onChange={e => { setCancelReason(e.target.value); setCancelError(null); }}
                  autoFocus
                  style={{
                    width: '100%', background: 'rgba(2,6,23,0.9)', border: '2px solid rgba(239,68,68,0.4)', borderRadius: '0.75rem',
                    padding: '0.65rem 0.875rem', color: 'white', fontWeight: 700, fontSize: '0.85rem', outline: 'none', resize: 'vertical'
                  }}
                />
              </div>

              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.5rem' }}>
                <button
                  type="button"
                  onClick={() => { setShowCancelModal(false); setPendingCancelRecord(null); }}
                  style={{ flex: 1, padding: '0.75rem', borderRadius: '0.75rem', background: 'rgba(255,255,255,0.05)', color: '#94a3b8', fontWeight: 900, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}
                >
                  VOLVER
                </button>
                <button
                  type="button"
                  onClick={handleConfirmCancel}
                  disabled={cancelSubmitting || !cancelReason.trim()}
                  style={{
                    flex: 2, padding: '0.75rem', borderRadius: '0.75rem', border: 'none',
                    cursor: (cancelSubmitting || !cancelReason.trim()) ? 'not-allowed' : 'pointer',
                    background: cancelReason.trim() ? 'linear-gradient(135deg,#ef4444,#dc2626)' : 'rgba(255,255,255,0.05)',
                    color: cancelReason.trim() ? 'white' : '#475569', fontWeight: 1000, fontSize: '0.85rem', textTransform: 'uppercase',
                    boxShadow: cancelReason.trim() ? '0 4px 15px rgba(239,68,68,0.4)' : 'none'
                  }}
                >
                  {cancelSubmitting ? '⏳ CANCELANDO...' : '🚫 CONFIRMAR CANCELACIÓN'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ─── MODAL: CUÁNTAS CAJAS (Multi-etiquetas) ─── */}
      {showBoxModal && pendingPrintRecord && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(12px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 150, padding: '1rem'
        }}>
          <div style={{
            background: '#0f172a', border: '2px solid #3b82f6', borderRadius: '1.5rem', padding: '2rem', width: '100%', maxWidth: '380px',
            boxShadow: '0 25px 50px -12px rgba(59,130,246,0.5)', textAlign: 'center'
          }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '1rem' }}>
              <div style={{ background: 'rgba(59,130,246,0.2)', padding: '1rem', borderRadius: '50%' }}>
                <Package size={32} color="#3b82f6" />
              </div>
            </div>
            <h3 style={{ fontSize: '1.1rem', fontWeight: 1000, color: 'white', marginBottom: '0.5rem', textTransform: 'uppercase' }}>
              MULTI-ETIQUETAS
            </h3>
            <p style={{ fontSize: '0.75rem', color: '#94a3b8', marginBottom: '1.25rem' }}>
              ¿Cuántas cajas necesita etiquetar?<br />
              Cada caja recibirá una etiqueta con "CAJA X de N".
            </p>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '1rem', marginBottom: '1.25rem' }}>
              <button onClick={() => setBoxCount(c => Math.max(1, parseInt(c) - 1))}
                style={{ width: 40, height: 40, borderRadius: '50%', background: 'rgba(255,255,255,0.08)', border: 'none', color: 'white', fontSize: '1.25rem', cursor: 'pointer', fontWeight: 900 }}>−</button>
              <input type="number" min="1" max="50" value={boxCount}
                onChange={e => setBoxCount(Math.max(1, parseInt(e.target.value) || 1))}
                style={{
                  width: 80, textAlign: 'center', background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(59,130,246,0.4)',
                  borderRadius: '0.75rem', padding: '0.5rem', color: 'white', fontWeight: 900, fontSize: '1.2rem', outline: 'none'
                }} />
              <button onClick={() => setBoxCount(c => Math.min(50, parseInt(c) + 1))}
                style={{ width: 40, height: 40, borderRadius: '50%', background: 'rgba(255,255,255,0.08)', border: 'none', color: 'white', fontSize: '1.25rem', cursor: 'pointer', fontWeight: 900 }}>+</button>
            </div>
            <p style={{ fontSize: '0.7rem', color: '#64748b', marginBottom: '1.25rem' }}>
              Se imprimirán {boxCount} etiqueta{boxCount > 1 ? 's' : ''} para el pedido #{pendingPrintRecord.pedido_num}
            </p>
            <div style={{ display: 'flex', gap: '0.75rem' }}>
              <button onClick={() => { setShowBoxModal(false); setPendingPrintRecord(null); }}
                style={{ flex: 1, padding: '0.75rem', borderRadius: '0.75rem', background: 'rgba(255,255,255,0.05)', color: '#94a3b8', fontWeight: 900, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}>
                CANCELAR
              </button>
              <button onClick={handleConfirmBoxPrint}
                style={{ flex: 2, padding: '0.75rem', borderRadius: '0.75rem', background: 'linear-gradient(135deg,#3b82f6,#1d4ed8)', color: 'white', fontWeight: 1000, fontSize: '0.85rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}>
                🖨️ IMPRIMIR {boxCount > 1 ? `${boxCount} CAJAS` : '1 ETIQUETA'}
              </button>
            </div>
          </div>
        </div>
      )}

      {boxPrintProgress !== null && (
        <div style={{
          position: 'fixed', bottom: '2rem', right: '2rem', background: '#0f172a', border: '1px solid #3b82f6',
          borderRadius: '1rem', padding: '1rem 1.5rem', zIndex: 200, minWidth: '220px'
        }}>
          <p style={{ color: 'white', fontWeight: 900, fontSize: '0.8rem', textTransform: 'uppercase', marginBottom: '0.5rem' }}>
            🖨️ Imprimiendo etiquetas... {boxPrintProgress}%
          </p>
          <div style={{ background: 'rgba(255,255,255,0.1)', borderRadius: '999px', height: 6, overflow: 'hidden' }}>
            <div style={{ background: '#3b82f6', height: '100%', width: `${boxPrintProgress}%`, transition: 'width 0.3s' }} />
          </div>
        </div>
      )}

      {/* Manual Quote Pop-Up Modal for Serigrafia */}
      {showQuoteModal && pendingQuoteItem && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(10px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 120, padding: '1rem'
        }}>
          <div style={{
            background: '#0f172a', border: '2px solid #3b82f6', borderRadius: '1.5rem', padding: '2rem', width: '100%', maxWidth: '420px',
            boxShadow: '0 25px 50px -12px rgba(59,130,246,0.5)', textAlign: 'center'
          }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '1rem' }}>
              <div style={{ background: 'rgba(59,130,246,0.2)', padding: '0.75rem', borderRadius: '50%' }}>
                <DollarSign size={32} color="#3b82f6" />
              </div>
            </div>

            <h3 style={{ fontSize: '1.2rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase', marginBottom: '0.5rem' }}>
              COTIZACIÓN MANUAL DE SERIGRAFÍA
            </h3>

            <p style={{ fontSize: '0.8rem', color: '#94a3b8', marginBottom: '1.25rem' }}>
              Ingrese el precio unitario cotizado por el proveedor <b>{formData.proveedor_nombre}</b> para el proceso <b>{pendingQuoteItem.proceso_nombre}</b> ({pendingQuoteItem.total_piezas} PZ).
            </p>

            <div style={{ marginBottom: '1.5rem', textAlign: 'left' }}>
              <label style={{ fontSize: '0.65rem', fontWeight: 1000, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '0.3rem' }}>
                PRECIO COTIZADO UNITARIO ($ / PRENDA) *
              </label>
              <input
                type="number"
                step="0.10"
                placeholder="Ej: 12.50"
                value={quotePrice}
                onChange={e => setQuotePrice(e.target.value)}
                autoFocus
                style={{
                  width: '100%', background: 'rgba(2,6,23,0.9)', border: '2px solid #3b82f6', borderRadius: '0.75rem',
                  padding: '0.75rem 1rem', color: 'white', fontWeight: 1000, fontSize: '1.1rem', outline: 'none'
                }}
              />
              {quotePrice && !isNaN(parseFloat(quotePrice)) && (
                <div style={{ marginTop: '0.5rem', fontSize: '0.75rem', color: '#22c55e', fontWeight: 900, textAlign: 'right' }}>
                  SUBTOTAL PROCESO: ${(parseFloat(quotePrice) * pendingQuoteItem.total_piezas).toLocaleString('es-MX', { minimumFractionDigits: 2 })}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: '0.75rem' }}>
              <button
                type="button"
                onClick={handleConfirmQuote}
                style={{
                  flex: 1, padding: '0.75rem', borderRadius: '0.75rem', background: '#3b82f6', color: 'white', fontWeight: 1000,
                  fontSize: '0.85rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase'
                }}
              >
                CONFIRMAR COTIZACIÓN
              </button>

              <button
                type="button"
                onClick={() => { setShowQuoteModal(false); setPendingQuoteItem(null); }}
                style={{
                  padding: '0.75rem 1rem', borderRadius: '0.75rem', background: 'rgba(255,255,255,0.08)', color: '#94a3b8', fontWeight: 900,
                  fontSize: '0.85rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase'
                }}
              >
                CANCELAR
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Catalog & Cost Management Modal (Gestión de Catálogos, Costos y Permisos) */}
      {showCatalogModal && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.75)', backdropFilter: 'blur(10px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100, padding: '1rem'
        }}>
          <div style={{
            background: '#0f172a', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '1.5rem', width: '100%', maxWidth: '650px',
            padding: '2rem', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.7)', maxHeight: '90vh', overflowY: 'auto'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', borderBottom: '1px solid rgba(255,255,255,0.08)', paddingBottom: '1rem' }}>
              <div>
                <h2 style={{ fontSize: '1.3rem', fontWeight: 1000, color: 'white', textTransform: 'uppercase' }}>
                  ⚙️ GESTIÓN DE CATÁLOGOS Y COSTOS - {activeSection}
                </h2>
                <p style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 800 }}>ADMINISTRACIÓN DE PROCESOS, PROVEEDORES Y COSTOS UNITARIOS</p>
              </div>
              <button onClick={() => setShowCatalogModal(false)} style={{ background: 'transparent', border: 'none', color: '#64748b', cursor: 'pointer' }}>
                <X size={24} />
              </button>
            </div>

            {/* Sub-tabs inside catalog modal */}
            <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.5rem' }}>
              <button
                onClick={() => setCatalogTab('procesos')}
                style={{
                  flex: 1, padding: '0.65rem', borderRadius: '0.75rem',
                  background: catalogTab === 'procesos' ? '#ef4444' : 'rgba(255,255,255,0.05)',
                  color: 'white', fontWeight: 1000, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase'
                }}
              >
                1. TIPOS DE PROCESO
              </button>
              <button
                onClick={() => setCatalogTab('proveedores')}
                style={{
                  flex: 1, padding: '0.65rem', borderRadius: '0.75rem',
                  background: catalogTab === 'proveedores' ? '#ef4444' : 'rgba(255,255,255,0.05)',
                  color: 'white', fontWeight: 1000, fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase'
                }}
              >
                2. PROVEEDORES
              </button>
            </div>

            {/* Catalog feedback message */}
            {catalogMsg && (
              <div style={{
                padding: '0.65rem 1rem', borderRadius: '0.75rem', marginBottom: '1rem',
                fontSize: '0.78rem', fontWeight: 900,
                background: catalogMsg.type === 'error' ? 'rgba(239,68,68,0.15)' : 'rgba(34,197,94,0.15)',
                border: `1px solid ${catalogMsg.type === 'error' ? 'rgba(239,68,68,0.3)' : 'rgba(34,197,94,0.3)'}`,
                color: catalogMsg.type === 'error' ? '#f87171' : '#4ade80'
              }}>
                {catalogMsg.text}
              </div>
            )}

            {/* Catalog Tab 1: Procesos */}
            {catalogTab === 'procesos' && (
              <div>
                <div style={{ display: 'grid', gridTemplateColumns: canSeeCosts ? '2fr 1fr auto' : '3fr auto', gap: '0.75rem', marginBottom: '1.5rem' }}>
                  <input
                    type="text"
                    placeholder="NUEVO NOMBRE DE PROCESO..."
                    value={newProcessName}
                    onChange={e => setNewProcessName(e.target.value)}
                    style={{ background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem' }}
                  />

                  {canSeeCosts && (
                    <input
                      type="number"
                      placeholder="COSTO / PZ ($)"
                      step="0.50"
                      value={newProcessCost}
                      onChange={e => setNewProcessCost(e.target.value)}
                      style={{ background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem' }}
                    />
                  )}

                  <button
                    onClick={handleAddProcess}
                    style={{ padding: '0.65rem 1.25rem', borderRadius: '0.75rem', background: '#22c55e', border: 'none', color: 'white', fontWeight: 1000, fontSize: '0.8rem', cursor: 'pointer', textTransform: 'uppercase' }}
                  >
                    AGREGAR
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {processTypes.map(pt => (
                    <div key={pt.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem', background: 'rgba(255,255,255,0.03)', borderRadius: '0.75rem', border: '1px solid rgba(255,255,255,0.06)' }}>
                      <div>
                        <span style={{ fontSize: '0.85rem', color: 'white', fontWeight: 900, textTransform: 'uppercase' }}>{pt.name}</span>
                        {canSeeCosts && (
                          <span style={{ fontSize: '0.75rem', color: '#22c55e', fontWeight: 900, marginLeft: '1rem' }}>
                            ${parseFloat(pt.unit_cost || 0).toFixed(2)} por prenda
                          </span>
                        )}
                      </div>

                      <button onClick={() => handleDeleteProcess(pt.id)} style={{ background: 'rgba(239,68,68,0.15)', border: 'none', color: '#f87171', padding: '0.4rem', borderRadius: '0.5rem', cursor: 'pointer' }}>
                        <Trash2 size={16} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Catalog Tab 2: Proveedores */}
            {catalogTab === 'proveedores' && (
              <div>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 1.5fr auto', gap: '0.75rem', marginBottom: '1.5rem' }}>
                  <input
                    type="text"
                    placeholder="NOMBRE PROVEEDOR..."
                    value={newSupplierName}
                    onChange={e => setNewSupplierName(e.target.value)}
                    style={{ background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem' }}
                  />

                  <input
                    type="text"
                    placeholder="TEL / CONTACTO (OPCIONAL)"
                    value={newSupplierContact}
                    onChange={e => setNewSupplierContact(e.target.value)}
                    style={{ background: 'rgba(2,6,23,0.8)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '0.75rem', padding: '0.65rem 0.875rem', color: 'white', fontWeight: 800, fontSize: '0.85rem' }}
                  />

                  <button
                    onClick={handleAddSupplier}
                    style={{ padding: '0.65rem 1.25rem', borderRadius: '0.75rem', background: '#22c55e', border: 'none', color: 'white', fontWeight: 1000, fontSize: '0.8rem', cursor: 'pointer', textTransform: 'uppercase' }}
                  >
                    AGREGAR
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {suppliers.map(s => (
                    <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem', background: 'rgba(255,255,255,0.03)', borderRadius: '0.75rem', border: '1px solid rgba(255,255,255,0.06)' }}>
                      <div>
                        <span style={{ fontSize: '0.85rem', color: 'white', fontWeight: 900, textTransform: 'uppercase' }}>{s.name}</span>
                        {s.contact_info && <span style={{ fontSize: '0.75rem', color: '#94a3b8', marginLeft: '1rem' }}>({s.contact_info})</span>}
                      </div>

                      <button onClick={() => handleDeleteSupplier(s.id)} style={{ background: 'rgba(239,68,68,0.15)', border: 'none', color: '#f87171', padding: '0.4rem', borderRadius: '0.5rem', cursor: 'pointer' }}>
                        <Trash2 size={16} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Label Preview & Print Dialog */}
      {selectedLabelRecord && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.8)', backdropFilter: 'blur(10px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 110, padding: '1rem'
        }}>
          <div style={{
            background: 'white', color: 'black', borderRadius: '1.5rem', padding: '1.75rem', width: '100%', maxWidth: '560px', textAlign: 'center',
            boxShadow: '0 25px 50px -12px rgba(0,0,0,0.8)'
          }}>
            <div style={{ borderBottom: '2px solid black', paddingBottom: '0.75rem', marginBottom: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 1000, fontSize: '1.1rem' }}>AIRMAN WMS - ETIQUETA QR</span>
              <button onClick={() => setSelectedLabelRecord(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontWeight: 900 }}>✕</button>
            </div>

            {/* Label Print Area (Standard 150mm x 100mm Layout) */}
            <div id="printable-label-content" style={{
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
              textAlign: 'left'
            }}>
              {/* Header Bar */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', borderBottom: '3.5pt solid #000', paddingBottom: '3px', marginBottom: '8px' }}>
                <span style={{ fontWeight: 950, fontSize: '13pt', textTransform: 'uppercase', letterSpacing: '0.3pt' }}>
                  AIRMAN WMS - PROCESO EXTERNO ({SECTION_LABELS[selectedLabelRecord.section] || selectedLabelRecord.section})
                </span>
                <span style={{ fontWeight: 800, fontSize: '11pt', color: '#000' }}>
                  {formatDateDDMMYYYY(selectedLabelRecord.created_at)}
                </span>
              </div>

              {/* Grid Body: Left details + Right QR */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flex: 1 }}>
                
                {/* Left Column: Operator Captured Information */}
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px', textAlign: 'left', minWidth: 0 }}>
                  <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                    <span style={{ fontSize: '15pt', fontWeight: 1000, color: '#000', letterSpacing: '-0.02em' }}>
                      PEDIDO: #{selectedLabelRecord.pedido_num}
                    </span>
                    {selectedLabelRecord.section === 'RECOLECCION' ? (
                      <span style={{ display: 'inline-block', width: '16px', height: '16px', border: '2pt solid #000', borderRadius: '2px' }} title="Check validación" />
                    ) : (
                      <span style={{ fontSize: '13pt', fontWeight: 900, color: '#000' }}>
                        ({selectedLabelRecord.total_piezas} PZ)
                      </span>
                    )}
                  </div>

                  <div style={{ fontSize: '10.5pt', lineHeight: 1.25, wordBreak: 'break-word', overflowWrap: 'break-word', whiteSpace: 'normal' }}>
                    <b style={{ fontWeight: 900 }}>CLIENTE:</b> <span style={{ fontWeight: 800, textTransform: 'uppercase' }}>{selectedLabelRecord.cliente}</span>
                  </div>

                  <div style={{ fontSize: '10.5pt', lineHeight: 1.25, wordBreak: 'break-word', overflowWrap: 'break-word', whiteSpace: 'normal' }}>
                    <b style={{ fontWeight: 900 }}>PROCESO:</b> <span style={{ fontWeight: 800, textTransform: 'uppercase' }}>{selectedLabelRecord.proceso_nombre}</span>
                  </div>

                  <div style={{ fontSize: '10.5pt', lineHeight: 1.25, wordBreak: 'break-word', overflowWrap: 'break-word', whiteSpace: 'normal' }}>
                    <b style={{ fontWeight: 900 }}>
                      {selectedLabelRecord.section === 'RECOLECCION' ? 'PROVEEDOR / # COTIZACIÓN:' : 'PROVEEDOR:'}
                    </b>{' '}
                    <span style={{ fontWeight: 800, textTransform: 'uppercase' }}>{selectedLabelRecord.proveedor_nombre || 'SIN ASIGNAR'}</span>
                  </div>

                  {/* Observaciones / Método de Pago (Multi-línea completo sin corte) */}
                  {selectedLabelRecord.observaciones && (
                    <div style={{
                      fontSize: '9.5pt',
                      lineHeight: 1.3,
                      color: '#000',
                      background: '#f8fafc',
                      border: '1.5pt solid #000',
                      padding: '4px 8px',
                      borderRadius: '4px',
                      wordBreak: 'break-word',
                      overflowWrap: 'break-word',
                      whiteSpace: 'normal',
                      marginTop: '2px'
                    }}>
                      <b style={{ fontWeight: 900 }}>
                        {selectedLabelRecord.section === 'RECOLECCION' ? 'OBS / MÉTODO DE PAGO:' : 'OBS:'}
                      </b>{' '}
                      <span style={{ fontWeight: 700 }}>{selectedLabelRecord.observaciones}</span>
                    </div>
                  )}
                </div>

                {/* Right Column: Unique QR Code & ID */}
                <div style={{ width: '120px', flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                  <div style={{ background: '#ffffff', padding: '2px', borderRadius: '4px' }}>
                    <QRCodeSVG value={selectedLabelRecord.id} size={105} level="M" includeMargin={false} />
                  </div>
                  <span style={{ fontSize: '7.5pt', fontWeight: 900, marginTop: '3px', letterSpacing: '-0.02em', textAlign: 'center', wordBreak: 'break-all' }}>
                    {selectedLabelRecord.id}
                  </span>
                </div>

              </div>

              {/* Safety Legend & Signature Line(s) */}
              {selectedLabelRecord.section === 'RECOLECCION' ? (
                <div style={{ marginTop: '8px', paddingTop: '6px', borderTop: '2.5pt solid #000', display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', fontSize: '8.5pt', fontWeight: 900, color: '#000' }}>
                    <span>ENTREGADO (FIRMA): _____________________</span>
                    <span>RECIBIDO (FIRMA): _____________________</span>
                  </div>
                  <div style={{ fontSize: '8pt', fontWeight: 900, color: '#000', textTransform: 'uppercase', letterSpacing: '-0.01em' }}>
                    ⚠️ CUIDAR LA VISIBILIDAD DE LA ETIQUETA
                  </div>
                </div>
              ) : (
                <div style={{ marginTop: '8px', paddingTop: '5px', borderTop: '2.5pt solid #000', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '4px' }}>
                  <div style={{ fontSize: '8.5pt', fontWeight: 900, color: '#000', textTransform: 'uppercase', letterSpacing: '-0.01em' }}>
                    ⚠️ CUIDAR LA VISIBILIDAD DE LA ETIQUETA
                  </div>
                  <div style={{ fontSize: '9pt', fontWeight: 900, color: '#000' }}>
                    RECIBIDO (FIRMA): _________________________
                  </div>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: '0.75rem', marginTop: '1.5rem', flexWrap: 'wrap' }}>
              <button
                onClick={() => triggerLabelPrint(selectedLabelRecord)}
                style={{
                  flex: 1, padding: '0.75rem', borderRadius: '0.75rem', background: '#ef4444', color: 'white', fontWeight: 1000,
                  fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem'
                }}
              >
                <Printer size={16} /> IMPRESIÓN DIRECTA TSC (4"x2")
              </button>
              
              <button
                onClick={() => window.print()}
                style={{
                  padding: '0.75rem 1rem', borderRadius: '0.75rem', background: '#3b82f6', color: 'white', fontWeight: 1000,
                  fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase'
                }}
              >
                📄 VÍA NAVEGADOR
              </button>

              <button
                onClick={() => setSelectedLabelRecord(null)}
                style={{
                  padding: '0.75rem 1rem', borderRadius: '0.75rem', background: '#e2e8f0', color: '#1e293b', fontWeight: 900,
                  fontSize: '0.8rem', border: 'none', cursor: 'pointer', textTransform: 'uppercase'
                }}
              >
                CERRAR
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        .spinner { animation: spin 1s linear infinite; }
        @keyframes spin { to { transform: rotate(360deg); } }
        .custom-scrollbar::-webkit-scrollbar { width: 6px; }
        .custom-scrollbar::-webkit-scrollbar-track { background: rgba(255,255,255,0.02); }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); borderRadius: 10px; }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: rgba(239,68,68,0.2); }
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
          #printable-label-content, #printable-label-content * { visibility: visible !important; }
          #printable-label-content {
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
