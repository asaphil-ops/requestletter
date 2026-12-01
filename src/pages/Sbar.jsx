import { useState, useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useUIStore } from '../store/uiStore'
import { useSbar, useCreateSbar, useUpdateSbar, useDeleteSbar, useProcessSbar } from '../hooks/useSbar'
import { useSettings } from '../hooks/useAccounts'
import { branchCodesMatch, getBranchCodeAliases, useBranches, useBranchMap, useBranchOptions, useBranchEmailMap } from '../hooks/useBranches'
import { useAuthStore } from '../store/authStore'
import { uploadToDrive, getFileContent, deleteFromDrive } from '../lib/gas'
import { supabase } from '../lib/supabase'
import { fmtNum, fmtCurrency, fmtDate, getUploadedAt, ROWS_PER_PAGE, sortByLatest } from '../lib/utils'
import { sanitizeInfoHtml } from '../lib/security'
import { validateAmount, validateDate, validateRequired } from '../lib/validation'
import StatusBadge from '../components/shared/StatusBadge'
import { OpsModal } from '../components/shared/ProcessModal'
import FilePreviewModal from '../components/shared/FilePreviewModal'
import TimelineModal from '../components/shared/TimelineModal'
import Pagination from '../components/shared/Pagination'
import { TableLoader, EmptyRow } from '../components/shared/Loader'
import SegmentedSearchSelect from '../components/shared/SegmentedSearchSelect'
import ActionMenu from '../components/shared/ActionMenu'
import PageHeader from '../components/shared/PageHeader'
import { WORKFLOW_MODULES } from '../lib/workflow'
import Swal from 'sweetalert2'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

const initialStatus = () => new URLSearchParams(window.location.search).get('status') || 'All'

function base64ToBytes(value) {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function makeZip(files) {
  const encoder = new TextEncoder()
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const crc32 = bytes => {
    let crc = 0xffffffff
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }
  const u16 = value => [value & 0xff, (value >>> 8) & 0xff]
  const u32 = value => [...u16(value), ...u16(value >>> 16)]
  const localParts = []
  const centralParts = []
  let offset = 0
  files.forEach(file => {
    const name = encoder.encode(file.name)
    const crc = crc32(file.bytes)
    const local = new Uint8Array([...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0), ...u32(crc), ...u32(file.bytes.length), ...u32(file.bytes.length), ...u16(name.length), ...u16(0), ...name, ...file.bytes])
    const central = new Uint8Array([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0), ...u32(crc), ...u32(file.bytes.length), ...u32(file.bytes.length), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...name])
    localParts.push(local)
    centralParts.push(central)
    offset += local.length
  })
  const centralSize = centralParts.reduce((size, part) => size + part.length, 0)
  const end = new Uint8Array([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(centralSize), ...u32(offset), ...u16(0)])
  return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' })
}

function safeFileName(value) {
  return String(value || 'SBAR').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'SBAR'
}

function uploadDateFields(date) {
  const month = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Manila', month: '2-digit' }).format(date)
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Manila', day: '2-digit' }).format(date)
  const year = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Manila', year: 'numeric' }).format(date)
  return { month: Number(month), formatted: `${month}-${day}-${year}` }
}

async function stampSbarPdf(bytes, referenceNo, date) {
  const pdf = await PDFDocument.load(bytes)
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const firstPage = pdf.getPages()[0]
  if (!firstPage) throw new Error('The selected PDF has no pages.')
  const { width, height } = firstPage.getSize()
  const scale = width / 792
  const x = width - 215 * scale
  const y = height - 49 * scale
  // The template already has clean, empty value cells for these fields. Write
  // directly into them so the table rules and surrounding form remain visible.
  const textColor = rgb(0.08, 0.16, 0.27)
  firstPage.drawText(referenceNo, { x: x + 3 * scale, y: y + 10 * scale, size: 10 * scale, font, color: textColor })
  firstPage.drawText(date, { x: x + 3 * scale, y: y - 7 * scale, size: 10 * scale, font, color: textColor })
  return pdf.save()
}

export default function Sbar() {
  const { canCheck, canUpload, isAdmin, isSuperAdmin, canForceDelete } = useAuthStore()
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState(initialStatus)
  const [type, setType] = useState('All')
  const [dateStart, setDateStart] = useState('')
  const [dateEnd, setDateEnd] = useState('')
  const [geoFilter, setGeoFilter] = useState({ operation: '', division: '', region: '', area: '', branchCode: '' })
  const [selected, setSelected] = useState([])
  const [showModal, setShowModal] = useState(false)
  const [editing, setEditing] = useState(null)
  const [opsTarget, setOpsTarget] = useState(null)
  const [previewFile, setPreviewFile] = useState(null)
  const [timelineTarget, setTimelineTarget] = useState(null)
  const [sortKey, setSortKey] = useState('created_at')
  const [sortDir, setSortDir] = useState('desc')
  const [density, setDensity] = useState('comfortable')
  const [giverLookupOpen, setGiverLookupOpen] = useState(false)
  const [receiverLookupOpen, setReceiverLookupOpen] = useState(false)

  const { data: allSbar = [], isLoading } = useSbar()
  const queryClient = useQueryClient()
  const { data: settings } = useSettings()
  const createSbar = useCreateSbar()
  const updateSbar = useUpdateSbar()
  const deleteSbar = useDeleteSbar()
  const processSbar = useProcessSbar()
  const { data: branches = [] } = useBranches()
  const branchMap = useBranchMap()
  const branchOptions = useBranchOptions()
  const branchEmailMap = useBranchEmailMap()
  const navigate = useNavigate()
  const titles = settings?.titles || []

  const handleSendEmail = (rec) => {
    const giverCode = (rec.giver || '').split(' - ')[0].trim().toUpperCase()
    const gDet = branchMap[giverCode] || {}

    // Auto-detect based on Giver's Operation (Case-insensitive lookup)
    const opKey = String(gDet.operation || '').toUpperCase()
    const opEmail = branchEmailMap[opKey] || branchEmailMap[giverCode]

    useUIStore.getState().openSendEmailModal({
      to: opEmail ? [opEmail] : [],
      subject: `${rec.type || 'SBAR'} - ${rec.giver} to ${rec.receiver}`,
      refId: rec.reference_no || rec.uniq_id,
      refType: 'SBAR',
      fileId: rec.file_id || '',
      emailDetails: {
        title: 'SBAR details', reference: rec.reference_no || rec.uniq_id, status: rec.status || 'Pending',
        rows: [
          ['Reference', rec.reference_no || rec.uniq_id], ['Status', rec.status || 'Pending'], ['Type', rec.type || 'SBAR'],
          ['Giver', rec.giver || ''], ['Receiver', rec.receiver || ''], ['Date', rec.date || ''],
          ['Description', rec.description || ''], ['Amount', rec.amount !== null && rec.amount !== undefined ? fmtCurrency(rec.amount) : ''],
          ['Remarks', rec.remarks || ''],
        ].filter(([, value]) => value !== null && value !== undefined && value !== ''),
        timelineTitle: 'SBAR timeline',
        timeline: [rec.created_at && { label: 'Encoded by Operations Finance', at: rec.created_at, description: 'SBAR details were entered and submitted for review.' }].filter(Boolean),
      },
    })
  }

  const handleBatchSendEmail = () => {
    const eligible = filtered.filter(r => selected.includes(r.uniq_id) && r.status === 'Approved')
    if (!eligible.length) return Swal.fire('Info', 'Select approved items first', 'info')

    const emails = eligible.flatMap(r => {
      const gCode = (r.giver || '').split(' - ')[0].trim().toUpperCase()
      const gDet = branchMap[gCode] || {}
      const opKey = String(gDet.operation || '').toUpperCase()
      return branchEmailMap[opKey] || branchEmailMap[gCode]
    }).filter(Boolean)

    useUIStore.getState().openSendEmailModal({
      to: [...new Set(emails)],
      subject: `Approved SBAR / Budget Transfer Batch (${eligible.length} items)`,
      refId: eligible.map(r => r.uniq_id).join(','),
      refType: 'SBAR Batch',
      allowNoAttachment: true,
      emailDetails: {
        title: 'SBAR batch details', reference: `${eligible.length} records`, status: 'Approved',
        rows: eligible.map((record, index) => [`${index + 1}. ${record.uniq_id || 'SBAR'}`, `${record.giver || ''} → ${record.receiver || ''} · ${fmtCurrency(record.amount)}`]),
      },
    })
  }

  const EMPTY_FORM = { type: 'SBAR', date: '', giverCode: '', giverName: '', receiverCode: '', receiverName: '', giverTitle: '', receiverTitle: '', description: '', amount: '' }
  const [form, setForm] = useState(EMPTY_FORM)

  const setGeo = (key, val) => {
    setGeoFilter(prev => {
      let next = { ...prev, [key]: val }

      if (key === 'operation') { next = { ...next, division: '', region: '', area: '', branchCode: '' } }
      else if (key === 'division')  { next = { ...next, region: '', area: '', branchCode: '' } }
      else if (key === 'region')    { next = { ...next, area: '', branchCode: '' } }
      else if (key === 'area')      { next = { ...next, branchCode: '' } }

      // Reverse cascading: selecting a branch auto-fills its geo fields
      if (key === 'branchCode' && val) {
        const codeAliases = getBranchCodeAliases(val)
        const branch = branches.find(b => {
          const bc = String(b.code || b.branch_code || b.branchCode || '').trim().toUpperCase()
          return codeAliases.includes(bc)
        })
        if (branch) {
          next = {
            ...next,
            operation: String(branch.operation || prev.operation || '').trim(),
            division: String(branch.division || prev.division || '').trim(),
            region: String(branch.region || prev.region || '').trim(),
            area: String(branch.area || prev.area || '').trim(),
          }
        }
      }

      return next
    })
    setPage(1)
  }

  // Dynamically compute geo lists based on current selected values (cascading options)
  const geoLists = useMemo(() => {
    // 1. Available Operations
    const operations = [...new Set(branches.map(b => b.operation).filter(Boolean))].sort()

    // 2. Filter branches by selected operation for Division
    let divBranches = branches
    if (geoFilter.operation) {
      divBranches = divBranches.filter(b => b.operation === geoFilter.operation)
    }
    const divisions = [...new Set(divBranches.map(b => b.division).filter(Boolean))].sort()

    // 3. Filter branches by selected operation & division for Region
    let regBranches = divBranches
    if (geoFilter.division) {
      regBranches = regBranches.filter(b => b.division === geoFilter.division)
    }
    const regions = [...new Set(regBranches.map(b => b.region).filter(Boolean))].sort()

    // 4. Filter branches by selected operation, division & region for Area
    let areaBranches = regBranches
    if (geoFilter.region) {
      areaBranches = areaBranches.filter(b => b.region === geoFilter.region)
    }
    const areas = [...new Set(areaBranches.map(b => b.area).filter(Boolean))].sort()

    // 5. Filter branches by selected operation, division, region & area for Branch Code
    let branchList = areaBranches
    if (geoFilter.area) {
      branchList = branchList.filter(b => b.area === geoFilter.area)
    }
    const branchesOptions = branchList
      .filter(b => b.code && b.name)
      .map(b => ({ value: b.code, label: `${b.code} - ${b.name}` }))
      .sort((a, b) => a.label.localeCompare(b.label))

    return { operations, divisions, regions, areas, branchesOptions }
  }, [branches, geoFilter.operation, geoFilter.division, geoFilter.region, geoFilter.area])

  const filtered = useMemo(() => {
    let arr = [...allSbar]
    if (status !== 'All') arr = arr.filter(r => r.status === status)
    if (type !== 'All')   arr = arr.filter(r => r.type === type)
    if (search) arr = arr.filter(r => (r.giver + r.receiver).toLowerCase().includes(search.toLowerCase()))
    if (dateStart) arr = arr.filter(r => String(r.date || '') >= dateStart)
    if (dateEnd) arr = arr.filter(r => String(r.date || '') <= dateEnd)
    if (geoFilter.operation || geoFilter.division || geoFilter.region || geoFilter.area || geoFilter.branchCode) {
      arr = arr.filter(r => {
        const bCode = (r.giver || '').split(' - ')[0].trim().toUpperCase()
        const bDet = branchMap[bCode]
        if (!bDet) return false

        if (geoFilter.operation && bDet.operation !== geoFilter.operation) return false
        if (geoFilter.division && bDet.division !== geoFilter.division) return false
        if (geoFilter.region && bDet.region !== geoFilter.region) return false
        if (geoFilter.area && bDet.area !== geoFilter.area) return false
        if (geoFilter.branchCode && !branchCodesMatch(bCode, geoFilter.branchCode)) return false
        return true
      })
    }
    if (sortKey === 'created_at' && sortDir === 'desc') return sortByLatest(arr)
    arr.sort((a, b) => {
      const av = a[sortKey] ?? ''; const bv = b[sortKey] ?? ''
      const cmp = typeof av === 'number' ? av - bv : String(av).localeCompare(String(bv))
      return sortDir === 'asc' ? cmp : -cmp
    })
    return arr
  }, [allSbar, status, type, search, dateStart, dateEnd, geoFilter, sortKey, sortDir, branchMap])

  const paged = filtered.slice((page-1)*ROWS_PER_PAGE, page*ROWS_PER_PAGE)

  const openModal = (rec = null) => {
    setEditing(rec)
    if (rec) {
      const g = (rec.giver || '').split(' - ')
      const r2 = (rec.receiver || '').split(' - ')
      setForm({ type: rec.type, date: rec.date, giverCode: g[0] || '', giverName: g.slice(1).join(' - '), receiverCode: r2[0] || '', receiverName: r2.slice(1).join(' - '), giverTitle: rec.giver_title || '', receiverTitle: rec.receiver_title || '', description: rec.description, amount: rec.amount })
    } else {
      const today = new Date().toISOString().split('T')[0]
      setForm({ ...EMPTY_FORM, date: today })
    }
    setShowModal(true)
  }

  const autoFillBranch = (codeKey, nameKey) => {
    const code = form[codeKey]?.trim().toUpperCase()
    if (!code) return
    branchOptions.find(b => b.value === code) && setForm(f => ({ ...f, [nameKey]: branchOptions.find(b => b.value === code)?.label?.split(' - ').slice(1).join(' - ') || '' }))
  }

  const handleSave = async () => {
    const requiredError = validateRequired(form, [
      { key: 'date', label: 'Date' },
      { key: 'giverCode', label: 'Giver branch' },
      { key: 'receiverCode', label: 'Receiver branch' },
      { key: 'giverTitle', label: 'Giver title' },
      { key: 'receiverTitle', label: 'Receiver title' },
      { key: 'amount', label: 'Amount' },
    ])
    const errorMessage = requiredError || validateDate(form.date, 'Date') || validateAmount(form.amount)
    if (errorMessage) return Swal.fire('Error', errorMessage, 'error')
    try {
      const payload = {
        type: form.type, date: form.date,
        giver: `${form.giverCode} - ${form.giverName}`,
        receiver: `${form.receiverCode} - ${form.receiverName}`,
        giverTitle: form.giverTitle, receiverTitle: form.receiverTitle,
        description: form.description, amount: form.amount
      }
      if (editing) {
        await updateSbar.mutateAsync({ uniqId: editing.uniq_id, updates: payload })
        Swal.fire('Updated!', '', 'success')
      } else {
        await createSbar.mutateAsync({ ...payload, uniqId: Date.now().toString() })
        Swal.fire('Created!', '', 'success')
      }
      setShowModal(false)
    } catch (err) { Swal.fire('Error', err.message, 'error') }
  }

  const handleDelete = (rec) => {
    Swal.fire({ title: 'Delete SBAR?', icon: 'warning', showCancelButton: true, confirmButtonColor: '#ef4444', confirmButtonText: 'Yes' })
      .then(r => { if (r.isConfirmed) deleteSbar.mutateAsync(rec.uniq_id).then(() => Swal.fire('Deleted!', '', 'success')) })
  }

  const handleBatchProcess = async (action) => {
    if (!selected.length) return Swal.fire('Info', 'No items selected', 'info')
    const requiredStatus = action === 'OPS_CHECK' ? 'Pending' : 'Checked'
    const eligible = filtered.filter(r => selected.includes(r.uniq_id) && r.status === requiredStatus)
    if (!eligible.length) return Swal.fire('Info', 'No eligible items for this action', 'info')
    const result = await Swal.fire({ title: `Process ${eligible.length} item(s)?`, icon: 'question', showCancelButton: true, confirmButtonText: 'Yes' })
    if (!result.isConfirmed) return
    try {
      await Promise.all(eligible.map(r => processSbar.mutateAsync({ uniqId: r.uniq_id, action, payload: {} })))
      setSelected([])
      Swal.fire('Done!', `Processed ${eligible.length} items.`, 'success')
    } catch (err) { Swal.fire('Error', err.message, 'error') }
  }

  const handleBatchDelete = async () => {
    if (!selected.length) return Swal.fire('Info', 'No items selected', 'info')
    const result = await Swal.fire({ title: `Delete ${selected.length} item(s)?`, text: 'Cannot be undone.', icon: 'warning', showCancelButton: true, confirmButtonColor: '#ef4444', confirmButtonText: 'Yes, delete' })
    if (!result.isConfirmed) return
    try {
      for (const id of selected) await deleteSbar.mutateAsync(id)
      setSelected([])
      Swal.fire('Deleted!', '', 'success')
    } catch (err) { Swal.fire('Error', err.message, 'error') }
  }

  const handleDownloadAttachments = async () => {
    const records = filtered.filter(record => record.file_id)
    if (!records.length) return Swal.fire('No attachments', 'There are no attachments in the filtered SBAR records.', 'info')
    Swal.fire({ title: 'Preparing PDF attachments...', text: `0 of ${records.length}`, allowOutsideClick: false, didOpen: () => Swal.showLoading() })
    const files = []
    const failures = []
    let nextIndex = 0
    let completed = 0
    const downloadWorker = async () => {
      while (nextIndex < records.length) {
        const record = records[nextIndex]
        nextIndex += 1
        try {
          const file = await getFileContent(record.file_id)
          if (file.mimeType === 'application/pdf' || String(file.name || '').toLowerCase().endsWith('.pdf')) {
            const baseName = safeFileName(`${record.reference_no || record.uniq_id || 'SBAR'}_${record.giver || ''}_${record.receiver || ''}`)
            files.push({ name: `${baseName}.pdf`, bytes: base64ToBytes(file.base64) })
          }
        } catch (error) {
          failures.push(`${record.reference_no || record.uniq_id}: ${error.message || 'download failed'}`)
        } finally {
          completed += 1
          Swal.update({ text: `${completed} of ${records.length}` })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, records.length) }, () => downloadWorker()))
    if (!files.length) return Swal.fire('No PDFs found', failures.length ? failures.slice(0, 5).join('\n') : 'The filtered records do not contain PDF attachments.', 'info')
    const zip = makeZip(files)
    const url = URL.createObjectURL(zip)
    const link = document.createElement('a')
    link.href = url
    link.download = `sbar_attachments_${dateStart || 'all'}_to_${dateEnd || 'all'}.zip`
    link.click()
    URL.revokeObjectURL(url)
    const note = failures.length ? ` ${failures.length} attachment(s) could not be fetched.` : ''
    await Swal.fire('Download ready', `${files.length} PDF attachment(s) downloaded as a ZIP.${note}`, failures.length ? 'warning' : 'success')
  }

  const handleProcess = async (action, payload, record) => {
    setOpsTarget(null)
    try {
      await processSbar.mutateAsync({ uniqId: record.uniq_id, action, payload })
      Swal.fire('Success', 'Processed', 'success')
    } catch (err) { Swal.fire('Error', err.message, 'error') }
  }

  const handleForwardToOpsPlanning = async (record) => {
    const result = await Swal.fire({
      title: 'Forward to OPS Planning?',
      text: `${record.uniq_id} will be marked as forwarded.`,
      icon: 'question',
      showCancelButton: true,
      confirmButtonText: 'Yes, forward',
      confirmButtonColor: '#0284c7',
    })
    if (!result.isConfirmed) return
    await handleProcess('OPS_FORWARD', {}, record)
  }

  const handleUpload = async (rec) => {
    const input = document.createElement('input'); input.type = 'file'
    input.onchange = async (e) => {
      const file = e.target.files[0]; if (!file) return
      try {
        Swal.fire({ title: 'Uploading...', allowOutsideClick: false, didOpen: () => Swal.showLoading() })
        const uploadedAt = new Date()
        const { month, formatted: uploadDate } = uploadDateFields(uploadedAt)
        let referenceNo = rec.reference_no
        if (!referenceNo) {
          const { data, error } = await supabase.rpc('next_sbar_reference', { p_month: month })
          if (error) throw error
          referenceNo = data
        }
        let uploadFile = file
        if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
          const stamped = await stampSbarPdf(await file.arrayBuffer(), referenceNo, uploadDate)
          uploadFile = new File([stamped], file.name.replace(/\.pdf$/i, '') + '.pdf', { type: 'application/pdf' })
        }
        const result = await uploadToDrive(uploadFile, { convertToPdf: true })
        const { error } = await supabase.from('sbar').update({
          file_id: result.fileId,
          reference_no: referenceNo,
          file_uploaded_at: uploadedAt.toISOString(),
        }).eq('uniq_id', rec.uniq_id)
        if (error) throw error
        Swal.fire('Uploaded!', '', 'success')
      } catch (err) { Swal.fire('Error', err.message, 'error') }
    }
    input.click()
  }

  const handleBackfillReferences = async () => {
    const records = allSbar
      .filter(record => record.file_id && (!record.reference_no || !record.file_uploaded_at))
      .sort((a, b) => (getUploadedAt(a)?.getTime() || 0) - (getUploadedAt(b)?.getTime() || 0))
    if (!records.length) return Swal.fire('Up to date', 'All previous SBAR uploads already have reference numbers and upload dates.', 'info')
    const confirm = await Swal.fire({
      title: `Update ${records.length} previous upload(s)?`,
      text: 'Each existing PDF will be stamped, saved as a replacement in Drive, and linked back to its SBAR record. Its original file will be moved to Drive trash after the replacement is saved.',
      icon: 'question', showCancelButton: true, confirmButtonText: 'Update previous uploads',
    })
    if (!confirm.isConfirmed) return
    const failures = []
    const cleanupWarnings = []
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]
      Swal.fire({ title: 'Updating previous SBAR uploads', text: `${index + 1} of ${records.length}`, allowOutsideClick: false, didOpen: () => Swal.showLoading() })
      let replacementId = ''
      let replacementLinked = false
      try {
        const original = await getFileContent(record.file_id)
        const date = record.file_uploaded_at ? new Date(record.file_uploaded_at) : (getUploadedAt(record) || new Date())
        const { month, formatted } = uploadDateFields(date)
        let referenceNo = record.reference_no
        if (!referenceNo) {
          const { data, error } = await supabase.rpc('next_sbar_reference', { p_month: month })
          if (error) throw error
          referenceNo = data
        }
        const stamped = await stampSbarPdf(base64ToBytes(original.base64), referenceNo, formatted)
        const replacement = new File([stamped], original.name || `${record.uniq_id}.pdf`, { type: 'application/pdf' })
        const uploaded = await uploadToDrive(replacement, { convertToPdf: false })
        replacementId = uploaded.fileId
        const { error } = await supabase.from('sbar').update({
          file_id: replacementId,
          reference_no: referenceNo,
          file_uploaded_at: date.toISOString(),
        }).eq('uniq_id', record.uniq_id)
        if (error) throw error
        replacementLinked = true
        try { await deleteFromDrive(record.file_id) } catch {
          cleanupWarnings.push(`${record.uniq_id}: updated; old Drive file could not be trashed`)
        }
      } catch (error) {
        if (replacementId && !replacementLinked) {
          try { await deleteFromDrive(replacementId) } catch { /* Preserve the record error. */ }
        }
        failures.push(`${record.uniq_id}: ${error.message || 'Could not update this upload'}`)
      }
    }
    await queryClient.invalidateQueries({ queryKey: ['sbar'] })
    if (failures.length || cleanupWarnings.length) {
      const summary = `${records.length - failures.length} updated. ${failures.length} failed.`
      const details = [...failures, ...cleanupWarnings].slice(0, 8).join('\n')
      await Swal.fire('Backfill finished with notes', `${summary}${details ? `\n${details}` : ''}`, 'warning')
    } else {
      await Swal.fire('Completed', `${records.length} previous SBAR upload(s) now have reference numbers and stamped PDFs.`, 'success')
    }
  }

  const exportCSV = () => {
    const rows = [['Date','Type','Giver','Receiver','Giver Title','Receiver Title','Description','Amount','Status'],
      ...filtered.map(r => [r.date,r.type,r.giver,r.receiver,r.giver_title,r.receiver_title,r.description,r.amount,r.status])]
    const csv = rows.map(row => row.map(v => `"${String(v??'').replace(/"/g,'""')}"`).join(',')).join('\n')
    const a = document.createElement('a'); a.href = 'data:text/csv;charset=utf-8,\uFEFF'+encodeURIComponent(csv)
    a.download = `sbar_${new Date().toISOString().split('T')[0]}.csv`; a.click()
  }

  const handleSort = (key) => { if (sortKey === key) setSortDir(d => d==='asc'?'desc':'asc'); else { setSortKey(key); setSortDir('asc') }; setPage(1) }
  const SortIcon = ({ k }) => sortKey === k ? <i className={`fas fa-sort-${sortDir==='asc'?'up':'down'} text-blue-500 text-xs ml-1`} /> : <i className="fas fa-sort text-gray-300 text-xs ml-1" />
  const selectOptions = (items) => items.map(item => ({ value: item, label: item }))

  return (
    <div>
      <PageHeader
        title="SBAR / Budget Transfer"
        subtitle="Manage budget transfers and SBAR requests"
        icon="fa-exchange-alt"
        actions={<>
          {selected.length > 0 && (
            <>
              {canCheck && <button onClick={() => handleBatchProcess('OPS_CHECK')} className="btn-primary text-xs px-3 py-2"><i className="fas fa-check-double mr-1" />Check ({selected.length})</button>}
              <button onClick={handleBatchSendEmail} className="btn-icon bg-amber-500 text-white text-xs px-3 py-2 rounded-lg"><i className="fas fa-envelope mr-1" />Email ({selected.length})</button>
              {isAdmin && <button onClick={handleBatchDelete} className="btn-danger text-xs px-3 py-2"><i className="fas fa-trash mr-1" />Delete ({selected.length})</button>}
            </>
          )}
          <button onClick={exportCSV} className="btn-secondary text-xs px-3 py-2"><i className="fas fa-file-excel mr-1 text-green-600" />Export</button>
          {canUpload && <button onClick={handleBackfillReferences} className="btn-secondary text-xs px-3 py-2"><i className="fas fa-stamp mr-1" />Update Previous References</button>}
          {canUpload && <button onClick={() => openModal()} className="btn-primary text-xs px-3 py-2"><i className="fas fa-plus mr-1" />New SBAR</button>}
        </>}
      />

      {/* Scorecard */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 mb-4">
        <div className="bg-gradient-to-br from-gray-600 to-gray-700 rounded-xl p-4 text-white shadow-sm">
          <div className="text-xs font-bold opacity-80 uppercase tracking-wide">Total Records</div>
          <div className="text-2xl font-bold mt-1">{filtered.length}</div>
        </div>
        <div className="bg-gradient-to-br from-emerald-500 to-emerald-600 rounded-xl p-4 text-white shadow-sm">
          <div className="text-xs font-bold opacity-80 uppercase tracking-wide">Total Amount</div>
          <div className="text-2xl font-bold mt-1">{fmtCurrency(filtered.reduce((sum, r) => sum + Number(r.amount || 0), 0))}</div>
        </div>
        <div className="bg-gradient-to-br from-amber-500 to-amber-600 rounded-xl p-4 text-white shadow-sm">
          <div className="text-xs font-bold opacity-80 uppercase tracking-wide">Pending</div>
          <div className="text-2xl font-bold mt-1">{filtered.filter(r => r.status === 'Pending').length}</div>
        </div>
        <div className="bg-gradient-to-br from-blue-500 to-blue-600 rounded-xl p-4 text-white shadow-sm">
          <div className="text-xs font-bold opacity-80 uppercase tracking-wide">Checked</div>
          <div className="text-2xl font-bold mt-1">{filtered.filter(r => r.status === 'Checked').length}</div>
        </div>
        {/* Removed Approved Scorecard */}
        {/* <div className="bg-gradient-to-br from-emerald-500 to-emerald-600 rounded-xl p-4 text-white shadow-sm">
          <div className="text-xs font-bold opacity-80 uppercase tracking-wide">Approved</div>
          <div className="text-2xl font-bold mt-1">{filtered.filter(r => r.status === 'Approved').length}</div> */}
      </div>

      {/* Filters */}
      <div className="card relative z-30 overflow-visible p-4 space-y-3 mb-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[240px] flex-1">
            <i className="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400" />
            <input
              className="input pl-9"
              placeholder="Search Giver, Receiver, or description..."
              value={search}
              onChange={e => { setSearch(e.target.value); setPage(1) }}
            />
          </div>
          <select
            className="input h-10 w-auto min-w-[140px] py-1.5 text-xs font-semibold"
            value={type}
            onChange={e => { setType(e.target.value); setPage(1) }}
          >
            <option value="All">All Types</option>
            <option>SBAR</option>
            <option>Budget Transfer</option>
          </select>
          <select
            className="input h-10 w-auto min-w-[155px] py-1.5 text-xs font-semibold"
            value={status}
            onChange={e => { setStatus(e.target.value); setPage(1) }}
          >
            <option value="All">All Status</option>
            {['Pending', 'Checked', 'Forwarded to OPS Planning', 'Rejected'].map(s => <option key={s}>{s}</option>)}
          </select>
          <input
            type="date"
            className="input h-10 w-[142px] py-1.5 text-xs font-semibold"
            value={dateStart}
            onChange={e => { setDateStart(e.target.value); setPage(1) }}
            title="Start Date"
          />
          <span className="text-xs font-semibold text-gray-400">to</span>
          <input
            type="date"
            className="input h-10 w-[142px] py-1.5 text-xs font-semibold"
            value={dateEnd}
            onChange={e => { setDateEnd(e.target.value); setPage(1) }}
            title="End Date"
          />
          <button
            onClick={() => {
              setSearch('')
              setStatus('All')
              setType('All')
              setDateStart('')
              setDateEnd('')
              setGeoFilter({ operation: '', division: '', region: '', area: '', branchCode: '' })
              setPage(1)
            }}
            className="btn-secondary h-10 text-xs px-3.5 whitespace-nowrap"
          >
            <i className="fas fa-sync-alt mr-1.5" />Reset Filters
          </button>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
          <SegmentedSearchSelect label="Operation" value={geoFilter.operation} options={selectOptions(geoLists.operations)} onChange={value => setGeo('operation', value)} className="w-full" />
          <SegmentedSearchSelect label="Division" value={geoFilter.division} options={selectOptions(geoLists.divisions)} onChange={value => setGeo('division', value)} className="w-full" />
          <SegmentedSearchSelect label="Region" value={geoFilter.region} options={selectOptions(geoLists.regions)} onChange={value => setGeo('region', value)} className="w-full" />
          <SegmentedSearchSelect label="Area" value={geoFilter.area} options={selectOptions(geoLists.areas)} onChange={value => setGeo('area', value)} className="w-full" />
          <SegmentedSearchSelect
            label="Branch"
            value={geoFilter.branchCode}
            options={geoLists.branchesOptions}
            onChange={value => setGeo('branchCode', value)}
            placeholder="All"
            className="w-full"
          />
        </div>
      </div>

      {/* Table */}
      <div className={`card relative z-0 overflow-hidden ${density === 'compact' ? 'density-compact' : ''}`}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-slate-800">
          <div>
            <div className="text-sm font-bold text-gray-900 dark:text-gray-100">SBAR Registry</div>
            <div className="text-xs text-gray-500 dark:text-gray-400">{filtered.length} records after filters · {filtered.filter(record => record.file_id).length} attachments</div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={handleDownloadAttachments} disabled={!filtered.some(record => record.file_id)} className="btn-primary h-9 px-3 text-xs disabled:cursor-not-allowed disabled:opacity-50">
              <i className="fas fa-download mr-1.5" />Download all PDFs
            </button>
            <div className="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-1 dark:border-slate-700 dark:bg-slate-900">
              {['comfortable', 'compact'].map(item => (
                <button
                  key={item}
                  onClick={() => setDensity(item)}
                  className={`rounded-md px-3 py-1 text-xs font-semibold capitalize transition ${density === item ? 'bg-white text-blue-600 shadow-sm dark:bg-slate-800 dark:text-sky-200' : 'text-gray-500 hover:text-gray-800 dark:text-slate-400 dark:hover:text-slate-100'}`}
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="overflow-x-auto overflow-y-auto max-h-[70vh] thick-scrollbar">
          <table className="w-full min-w-[1400px] table-fixed">
            <thead className="sticky top-0 z-20 bg-white dark:bg-slate-900 shadow-sm">
              <tr>
                <th className="table-th w-10"><input type="checkbox" className="rounded" checked={paged.length>0&&paged.every(r=>selected.includes(r.uniq_id))} onChange={e=>setSelected(e.target.checked?[...new Set([...selected,...paged.map(r=>r.uniq_id)])]:selected.filter(id=>!paged.map(r=>r.uniq_id).includes(id)))} /></th>
                <th className="table-th w-12">#</th>
                {[['created_at','Date Uploaded'],['type','Type']].map(([k,l])=>(
                  <th key={k} className={`table-th cursor-pointer sticky-header ${k === 'created_at' ? 'w-44' : 'w-32'}`} onClick={()=>handleSort(k)}>{l}<SortIcon k={k} /></th>
                ))}
                <th className="table-th w-36">Reference No.</th>
                <th className="table-th w-64">Giver / Receiver</th>
                <th className="table-th w-44">Account Titles</th>
                <th className="table-th w-48">Description</th>
                <th className="table-th cursor-pointer sticky-header w-32" onClick={()=>handleSort('amount')}>Amount<SortIcon k="amount" /></th>
                <th className="table-th cursor-pointer sticky-header w-60" onClick={()=>handleSort('status')}>Status<SortIcon k="status" /></th>
                <th className="table-th w-44">Uploader</th>
                <th className="table-th hidden md:table-cell w-44">Checked By</th>

                <th className="table-th table-actions-sticky text-right w-28">Actions</th>
              </tr>
            </thead>
            <tbody>
              {isLoading ? <TableLoader /> : paged.length===0 ? <EmptyRow cols={13} /> :
                paged.map((r, idx) => {
                  const uploadedAt = r.file_uploaded_at ? new Date(r.file_uploaded_at) : getUploadedAt(r)
                  return (
                  <tr key={r.uniq_id} className="table-tr">
                    <td className="table-td"><input type="checkbox" className="rounded" checked={selected.includes(r.uniq_id)} onChange={e=>setSelected(e.target.checked?[...selected,r.uniq_id]:selected.filter(id=>id!==r.uniq_id))} /></td>
                    <td className="table-td text-gray-400 text-xs">{(page-1)*ROWS_PER_PAGE+idx+1}</td>
                    <td className="table-td text-sm whitespace-nowrap">
                      <div className="font-semibold text-sm">
                        {uploadedAt ? uploadedAt.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' }) : '—'}
                      </div>
                      <div className="text-xs text-gray-400">
                        {uploadedAt ? uploadedAt.toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' }) : ''}
                      </div>
                    </td>
                    <td className="table-td"><span className="badge badge-checked text-xs">{r.type}</span></td>
                    <td className="table-td text-xs font-semibold whitespace-nowrap">{r.reference_no || '—'}</td>
                    <td className="table-td text-sm min-w-0">
                      <div className="font-semibold truncate" title={r.giver}>{r.giver}</div>
                      <div className="flex items-center gap-1 text-gray-400 text-xs my-0.5"><i className="fas fa-arrow-down text-[9px]" /></div>
                      <div className="font-semibold truncate" title={r.receiver}>{r.receiver}</div>
                    </td>
                    <td className="table-td text-xs">
                      <div className="truncate" title={r.giver_title}>{r.giver_title}</div>
                      <i className="fas fa-arrow-right text-gray-300 text-[9px] my-0.5 block" />
                      <div className="truncate" title={r.receiver_title}>{r.receiver_title}</div>
                    </td>
                    <td className="table-td text-xs text-gray-500 truncate" title={r.description || ''}>{r.description||'-'}</td>
                    <td className="table-td font-semibold whitespace-nowrap">{fmtCurrency(r.amount)}</td>
                    <td className="table-td whitespace-nowrap"><StatusBadge status={r.status} remarks={r.remarks} emailSent={r.email_sent} emailSentAt={r.email_sent_at} fileId={r.file_id} /></td>
                    <td className="table-td text-xs" dangerouslySetInnerHTML={{ __html: sanitizeInfoHtml(r.uploader_info||r.uploader||'—') }} />
                    <td className="table-td text-xs hidden md:table-cell" dangerouslySetInnerHTML={{ __html: sanitizeInfoHtml(r.ops_info||'—') }} />

                    <td className="table-td table-actions-sticky">
                      <ActionMenu actions={[
                        { label: 'Preview', icon: 'fa-eye', tone: r.file_id ? 'cyan' : 'gray', disabled: !r.file_id, title: r.file_id ? 'Preview' : 'No file', onClick: () => r.file_id && setPreviewFile(r.file_id) },
                        { label: 'History', icon: 'fa-clock-rotate-left', tone: 'slate', onClick: () => setTimelineTarget(r) },
                        canUpload && { label: 'Upload', icon: 'fa-upload', tone: 'blue', onClick: () => handleUpload(r) },
                        canUpload && { label: 'Edit', icon: 'fa-pencil-alt', tone: 'gray', onClick: () => openModal(r) },
                        r.status === 'Pending' && canCheck && { label: 'Check', icon: 'fa-check', tone: 'blue', onClick: () => setOpsTarget(r) },
                        canCheck && !['Forwarded to OPS Planning', 'Rejected'].includes(r.status) && { label: 'Forward to OPS Planning', icon: 'fa-paper-plane', tone: 'cyan', onClick: () => handleForwardToOpsPlanning(r) },
                        { label: 'Send Email', icon: 'fa-envelope', tone: ['Checked', 'Forwarded to OPS Planning'].includes(r.status) ? 'amber' : 'gray', disabled: !['Checked', 'Forwarded to OPS Planning'].includes(r.status), title: ['Checked', 'Forwarded to OPS Planning'].includes(r.status) ? 'Send Email' : 'Available only for Checked or Forwarded status', onClick: () => handleSendEmail(r) },
                        isAdmin && !isSuperAdmin && r.status !== 'Checked' && { label: 'Delete', icon: 'fa-trash', tone: 'red', onClick: () => handleDelete(r) },
                        isSuperAdmin && canForceDelete && { label: 'Force Delete', icon: 'fa-trash', tone: 'orange', onClick: () => handleDelete(r) },
                      ]} />
                    </td>
                  </tr>
                  )
                })
              }
              {/* Total row */}
              {paged.length > 0 && (
                <tr className="bg-gray-50 dark:bg-slate-800/50 font-semibold">
                  <td className="table-td" colSpan={7}>
                    <span className="text-sm text-gray-700 dark:text-gray-200">Total ({paged.length} rows on this page)</span>
                  </td>
                  <td className="table-td font-bold text-gray-900 dark:text-gray-100 text-sm">
                    {fmtCurrency(paged.reduce((sum, r) => sum + Number(r.amount || 0), 0))}
                  </td>
                  <td className="table-td" colSpan={5}></td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <Pagination page={page} total={filtered.length} onChange={setPage} />
      </div>

      {/* Modal */}
      {showModal && (
        <div className="modal-backdrop" onClick={()=>setShowModal(false)}>
          <div className="modal-panel max-w-lg max-h-[90vh] flex flex-col overflow-hidden" onClick={e=>e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title"><i className="fas fa-exchange-alt text-sky-200" />{editing?'Edit SBAR':'New SBAR / Transfer'}</h3>
              <p className="modal-subtitle">Transfer budget between branch accounts</p>
            </div>
            <div className="modal-body space-y-3 flex-1 overflow-y-auto min-h-0">
              <div className="grid grid-cols-2 gap-3">
                <div><label className="label">Type</label><select className="input" value={form.type} onChange={e=>setForm(f=>({...f,type:e.target.value}))}><option>SBAR</option><option>Budget Transfer</option></select></div>
                <div><label className="label">Date</label><input type="date" className="input" value={form.date} onChange={e=>setForm(f=>({...f,date:e.target.value}))} /></div>
              </div>
              <div className="p-3 bg-blue-50 dark:bg-sky-400/10 border border-blue-100 dark:border-sky-300/20 rounded-xl">
                <label className="label text-blue-600 dark:text-sky-200 mb-2">GIVER Branch</label>
                <div className="grid grid-cols-2 gap-2">
                  <div className="relative">
                    <input
                      className="input text-sm font-semibold uppercase"
                      placeholder="Code (e.g. B0001)"
                      value={form.giverCode}
                      onFocus={() => setGiverLookupOpen(true)}
                      onBlur={() => setTimeout(() => setGiverLookupOpen(false), 200)}
                      onChange={e => {
                        const code = e.target.value.toUpperCase().replace(/O/g, '0')
                        const branch = branchOptions.find(b => b.value === code)
                        setForm(f => ({ ...f, giverCode: code, giverName: branch ? branch.label.split(' - ').slice(1).join(' - ') : '' }))
                        setGiverLookupOpen(true)
                      }}
                    />
                    {giverLookupOpen && (
                      <div className="absolute left-0 right-0 top-full z-40 mt-1 max-h-72 overflow-y-auto rounded-xl border border-blue-500 bg-white shadow-xl">
                        {(() => {
                          const needle = String(form.giverCode || '').trim().toLowerCase()
                          const matches = (needle ? branchOptions.filter(branch => `${branch.value} ${branch.label}`.toLowerCase().includes(needle)) : branchOptions).slice(0, 10)
                          return matches.length === 0 ? (
                            <div className="px-4 py-3 text-sm text-slate-500">No branch found</div>
                          ) : matches.map(branch => (
                            <button
                              key={branch.value}
                              type="button"
                              className="grid w-full grid-cols-[72px_1fr] gap-2 border-b border-slate-100 px-4 py-2.5 text-left text-sm transition last:border-b-0 hover:bg-blue-50"
                              onMouseDown={event => {
                                event.preventDefault()
                                setForm(f => ({ ...f, giverCode: branch.value, giverName: branch.label.split(' - ').slice(1).join(' - ') }))
                                setGiverLookupOpen(false)
                              }}
                            >
                              <span className="font-bold text-blue-700">{branch.value}</span>
                              <span className="text-slate-600 truncate">{branch.label.split(' - ').slice(1).join(' - ')}</span>
                            </button>
                          ))
                        })()}
                      </div>
                    )}
                  </div>
                  <div><input className="input text-sm text-rose-700 font-semibold" readOnly value={form.giverName} placeholder="Branch name" /></div>
                </div>
              </div>
              <div className="p-3 bg-emerald-50 dark:bg-emerald-400/10 border border-emerald-100 dark:border-emerald-300/20 rounded-xl">
                <label className="label text-emerald-600 dark:text-emerald-200 mb-2">RECEIVER Branch</label>
                <div className="grid grid-cols-2 gap-2">
                  <div className="relative">
                    <input
                      className="input text-sm font-semibold uppercase"
                      placeholder="Code (e.g. B0001)"
                      value={form.receiverCode}
                      onFocus={() => setReceiverLookupOpen(true)}
                      onBlur={() => setTimeout(() => setReceiverLookupOpen(false), 200)}
                      onChange={e => {
                        const code = e.target.value.toUpperCase().replace(/O/g, '0')
                        const branch = branchOptions.find(b => b.value === code)
                        setForm(f => ({ ...f, receiverCode: code, receiverName: branch ? branch.label.split(' - ').slice(1).join(' - ') : '' }))
                        setReceiverLookupOpen(true)
                      }}
                    />
                    {receiverLookupOpen && (
                      <div className="absolute left-0 right-0 top-full z-40 mt-1 max-h-72 overflow-y-auto rounded-xl border border-emerald-500 bg-white shadow-xl">
                        {(() => {
                          const needle = String(form.receiverCode || '').trim().toLowerCase()
                          const matches = (needle ? branchOptions.filter(branch => `${branch.value} ${branch.label}`.toLowerCase().includes(needle)) : branchOptions).slice(0, 10)
                          return matches.length === 0 ? (
                            <div className="px-4 py-3 text-sm text-slate-500">No branch found</div>
                          ) : matches.map(branch => (
                            <button
                              key={branch.value}
                              type="button"
                              className="grid w-full grid-cols-[72px_1fr] gap-2 border-b border-slate-100 px-4 py-2.5 text-left text-sm transition last:border-b-0 hover:bg-emerald-50"
                              onMouseDown={event => {
                                event.preventDefault()
                                setForm(f => ({ ...f, receiverCode: branch.value, receiverName: branch.label.split(' - ').slice(1).join(' - ') }))
                                setReceiverLookupOpen(false)
                              }}
                            >
                              <span className="font-bold text-emerald-700">{branch.value}</span>
                              <span className="text-slate-600 truncate">{branch.label.split(' - ').slice(1).join(' - ')}</span>
                            </button>
                          ))
                        })()}
                      </div>
                    )}
                  </div>
                  <div><input className="input text-sm text-rose-700 font-semibold" readOnly value={form.receiverName} placeholder="Branch name" /></div>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div><label className="label">Account Title (Giver)</label><select className="input" value={form.giverTitle} onChange={e=>setForm(f=>({...f,giverTitle:e.target.value}))}><option value="">Select...</option>{titles.map(t=><option key={t}>{t}</option>)}</select></div>
                <div><label className="label">Account Title (Receiver)</label><select className="input" value={form.receiverTitle} onChange={e=>setForm(f=>({...f,receiverTitle:e.target.value}))}><option value="">Select...</option>{titles.map(t=><option key={t}>{t}</option>)}</select></div>
              </div>
              <div><label className="label">Description</label><textarea className="input resize-none" rows={2} value={form.description} onChange={e=>setForm(f=>({...f,description:e.target.value}))} /></div>
              <div><label className="label">Amount (₱)</label><input type="number" className="input" value={form.amount} onChange={e=>setForm(f=>({...f,amount:e.target.value}))} /></div>
            </div>
            <div className="flex gap-2 mt-5 justify-end border-t border-slate-200 bg-white px-6 py-4 shrink-0">
              <button onClick={()=>setShowModal(false)} className="btn-secondary">Cancel</button>
              <button onClick={handleSave} className="btn-primary">{editing?'Update':'Submit'}</button>
            </div>
          </div>
        </div>
      )}

      {opsTarget&&<OpsModal record={opsTarget} onConfirm={(a,p)=>handleProcess(a,p,opsTarget)} onClose={()=>setOpsTarget(null)} />}
      {timelineTarget && <TimelineModal record={timelineTarget} module={WORKFLOW_MODULES.sbar} onClose={() => setTimelineTarget(null)} />}
      {previewFile&&<FilePreviewModal fileId={previewFile} onClose={()=>setPreviewFile(null)} />}
    </div>
  )
}
