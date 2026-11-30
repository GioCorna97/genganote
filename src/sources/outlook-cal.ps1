# Crea un appuntamento nel calendario predefinito di Outlook classico (COM). Nessun invitato: nessuna email parte.
# Uso: powershell -File outlook-cal.ps1 -In evento.json -Out esito.json
#      powershell -File outlook-cal.ps1 -DeleteId <EntryID> -Out esito.json   (elimina un evento creato da GengaNote)
# evento.json: { title, start: "yyyy-MM-ddTHH:mm", end, allDay, location, body, reminder (minuti, -1 = nessuno) }
# Outlook in cached mode salva prima in locale: forzo Invia/Ricevi e aspetto prima di richiuderlo (se l'ho aperto io).
param([string]$In, [string]$Out, [string]$DeleteId)
$ErrorActionPreference = 'Stop'
$wasRunning = @(Get-Process OUTLOOK -ErrorAction SilentlyContinue).Count -gt 0
$ol = $null

function Write-Result($o) {
  $json = ConvertTo-Json -InputObject $o -Compress
  [IO.File]::WriteAllText($Out, $json, (New-Object Text.UTF8Encoding $false))
}

try {
  if ($DeleteId) {
    $ol = New-Object -ComObject Outlook.Application
    $ns = $ol.GetNamespace('MAPI')
    $ns.GetItemFromID($DeleteId).Delete()
    try { $ns.SendAndReceive($false) } catch {}
    Start-Sleep -Seconds ($(if ($wasRunning) { 2 } else { 12 }))
    Write-Result @{ ok = $true }
    return
  }
  $e = [IO.File]::ReadAllText($In, [Text.Encoding]::UTF8) | ConvertFrom-Json
  $fmt = 'yyyy-MM-ddTHH:mm'
  $start = [datetime]::ParseExact($e.start, $fmt, $null)
  $end = [datetime]::ParseExact($e.end, $fmt, $null)

  $ol = New-Object -ComObject Outlook.Application
  $ns = $ol.GetNamespace('MAPI')
  $a = $ol.CreateItem(1)                       # olAppointmentItem
  $a.Subject = "$($e.title)"
  if ($e.allDay) { $a.AllDayEvent = $true; $a.Start = $start.Date; $a.End = $end.Date }
  else { $a.Start = $start; $a.End = $end }
  if ($e.location) { $a.Location = "$($e.location)" }
  if ($e.body) { $a.Body = "$($e.body)" }
  $a.BusyStatus = 2                            # olBusy
  if ($e.reminder -ge 0) { $a.ReminderSet = $true; $a.ReminderMinutesBeforeStart = [int]$e.reminder } else { $a.ReminderSet = $false }
  $a.Save()
  $entryId = $a.EntryID
  $globalId = $a.GlobalAppointmentID

  # sincronizza con il server, così l'evento arriva subito su Outlook nuovo / web / telefono
  try { $ns.SendAndReceive($false) } catch {}
  Start-Sleep -Seconds ($(if ($wasRunning) { 2 } else { 12 }))

  Write-Result @{ ok = $true; entryId = $entryId; globalId = $globalId }
} catch {
  Write-Result @{ ok = $false; error = "$($_.Exception.Message)" }
} finally {
  if (-not $wasRunning -and $ol) { try { $ol.Quit() } catch {} }
}
