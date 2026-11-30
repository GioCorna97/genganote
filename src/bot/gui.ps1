# gui.ps1 - host persistente delle operazioni GUI di pc-mcp.js.
# Legge una richiesta JSON per riga da stdin e risponde con una riga JSON su stdout.
# Tutte le coordinate ricevute sono gia' in pixel FISICI (la conversione dallo screenshot la fa pc-mcp.js).
# Nota: file ASCII (PowerShell 5.1 legge i .ps1 senza BOM come ANSI).
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

$csharp = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public class WinInfo {
  public long hwnd; public string title; public string proc; public int pid;
  public int x; public int y; public int w; public int h; public bool minimized;
}

public static class G {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public MOUSEINPUT mi; [FieldOffset(8)] public KEYBDINPUT ki; }
  delegate bool EnumProc(IntPtr h, IntPtr l);

  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScan(char c);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetWindowLongPtr(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);

  static void Send(INPUT i) { SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT))); }

  public static void MouseEv(uint flags, int data) {
    INPUT i = new INPUT(); i.type = 0; i.mi.dwFlags = flags; i.mi.mouseData = unchecked((uint)data); Send(i);
  }

  public static void KeyEv(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT(); i.type = 1; i.ki.wVk = vk; i.ki.wScan = scan; i.ki.dwFlags = flags; Send(i);
  }

  // Movimento animato: ~20 passi, ease-in-out, circa 350 ms.
  public static void MoveTo(int tx, int ty) {
    POINT p; GetCursorPos(out p);
    int sx = p.X, sy = p.Y;
    if (sx == tx && sy == ty) return;
    for (int i = 1; i <= 20; i++) {
      double t = i / 20.0;
      double e = t < 0.5 ? 2 * t * t : 1 - Math.Pow(-2 * t + 2, 2) / 2;
      SetCursorPos((int)Math.Round(sx + (tx - sx) * e), (int)Math.Round(sy + (ty - sy) * e));
      Thread.Sleep(17);
    }
    SetCursorPos(tx, ty);
  }

  public static void Click(string button, bool dbl) {
    uint dn = 0x0002, up = 0x0004;
    if (button == "right") { dn = 0x0008; up = 0x0010; }
    else if (button == "middle") { dn = 0x0020; up = 0x0040; }
    MouseEv(dn, 0); MouseEv(up, 0);
    if (dbl) { Thread.Sleep(60); MouseEv(dn, 0); MouseEv(up, 0); }
  }

  public static void TypeText(string s, int delay) {
    foreach (char c in s) {
      if (c == '\r') continue;
      if (c == '\n') { KeyEv(0x0D, 0, 0); KeyEv(0x0D, 0, 2); }
      else if (c == '\t') { KeyEv(0x09, 0, 0); KeyEv(0x09, 0, 2); }
      else { KeyEv(0, (ushort)c, 0x0004); KeyEv(0, (ushort)c, 0x0006); }
      if (delay > 0) Thread.Sleep(delay);
    }
  }

  public static List<WinInfo> ListWindows() {
    var list = new List<WinInfo>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      int len = GetWindowTextLength(h);
      if (len == 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(h, sb, sb.Capacity);
      int cloaked = 0;
      DwmGetWindowAttribute(h, 14, out cloaked, 4);
      if (cloaked != 0) return true;
      long ex = GetWindowLongPtr(h, -20).ToInt64();
      if ((ex & 0x80) != 0) return true; // WS_EX_TOOLWINDOW
      RECT r; GetWindowRect(h, out r);
      int w = r.Right - r.Left, hh = r.Bottom - r.Top;
      bool min = IsIconic(h);
      if (!min && (w <= 0 || hh <= 0)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      string pn = "";
      try { pn = Process.GetProcessById((int)pid).ProcessName; } catch { }
      list.Add(new WinInfo { hwnd = h.ToInt64(), title = sb.ToString(), proc = pn, pid = (int)pid, x = r.Left, y = r.Top, w = w, h = hh, minimized = min });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  static bool TryFocus(IntPtr h) {
    IntPtr fg = GetForegroundWindow();
    uint dummy;
    uint fgThread = GetWindowThreadProcessId(fg, out dummy);
    uint cur = GetCurrentThreadId();
    bool att = false;
    if (fgThread != 0 && fgThread != cur) att = AttachThreadInput(cur, fgThread, true);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    if (att) AttachThreadInput(cur, fgThread, false);
    return GetForegroundWindow() == h;
  }

  public static bool Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
    if (TryFocus(h)) return true;
    // Solo se il primo tentativo fallisce: un tap di Alt sblocca SetForegroundWindow.
    // (Un Alt "a vuoto" sempre attivo attiverebbe i KeyTip nelle app Office.)
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    return TryFocus(h);
  }
}
'@

Add-Type -TypeDefinition $csharp -Language CSharp
# Per-monitor DPI aware v2 PRIMA di caricare WinForms/GDI: le coordinate diventano fisiche.
[void][G]::SetProcessDpiAwarenessContext([IntPtr](-4))
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function Resolve-Key([string]$t) {
  $named = @{
    'enter' = 0x0D; 'return' = 0x0D; 'esc' = 0x1B; 'escape' = 0x1B; 'tab' = 0x09; 'space' = 0x20
    'backspace' = 0x08; 'bksp' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'ins' = 0x2D
    'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pgup' = 0x21; 'pagedown' = 0x22; 'pgdn' = 0x22
    'left' = 0x25; 'up' = 0x26; 'right' = 0x27; 'down' = 0x28; 'printscreen' = 0x2C; 'capslock' = 0x14
  }
  $extKeys = @(0x2E, 0x2D, 0x24, 0x23, 0x21, 0x22, 0x25, 0x26, 0x27, 0x28, 0x2C)
  if ($named.ContainsKey($t)) {
    $vk = [int]$named[$t]
    return @{ vk = $vk; ext = [bool]($extKeys -contains $vk); mods = @() }
  }
  if ($t -match '^f([1-9]|1[0-9]|2[0-4])$') {
    return @{ vk = (0x6F + [int]$matches[1]); ext = $false; mods = @() }
  }
  if ($t.Length -eq 1) {
    $s = [int][G]::VkKeyScan([char]$t)
    if ($s -eq -1) { throw "Tasto non riconosciuto: $t" }
    $vk = $s -band 0xFF
    $st = ($s -shr 8) -band 0xFF
    $mods = @()
    if ($st -band 1) { $mods += 0x10 }
    if ($st -band 2) { $mods += 0x11 }
    if ($st -band 4) { $mods += 0x12 }
    return @{ vk = $vk; ext = $false; mods = $mods }
  }
  throw "Tasto non riconosciuto: $t"
}

function Press-Combo([string]$combo) {
  $parts = @(([string]$combo).ToLower().Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
  if ($parts.Count -eq 0) { throw 'Combinazione vuota' }
  $modNames = @{ 'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'windows' = 0x5B; 'meta' = 0x5B }
  $mods = New-Object System.Collections.ArrayList
  for ($i = 0; $i -lt $parts.Count - 1; $i++) {
    $p = $parts[$i]
    if (-not $modNames.ContainsKey($p)) { throw "Modificatore non valido: $p" }
    [void]$mods.Add([int]$modNames[$p])
  }
  $main = Resolve-Key $parts[$parts.Count - 1]
  foreach ($m in $main.mods) { [void]$mods.Add([int]$m) }
  foreach ($m in $mods) { [G]::KeyEv([uint16]$m, [uint16]0, [uint32]0) }
  $mainFlags = 0
  if ($main.ext) { $mainFlags = 1 }
  [G]::KeyEv([uint16]$main.vk, [uint16]0, [uint32]$mainFlags)
  [System.Threading.Thread]::Sleep(20)
  [G]::KeyEv([uint16]$main.vk, [uint16]0, [uint32]($mainFlags + 2))
  for ($i = $mods.Count - 1; $i -ge 0; $i--) { [G]::KeyEv([uint16]$mods[$i], [uint16]0, [uint32]2) }
}

function Get-Screens { return ,[System.Windows.Forms.Screen]::AllScreens }

function Invoke-Op($req) {
  switch ([string]$req.op) {
    'monitors' {
      $screens = Get-Screens
      $o = @()
      for ($i = 0; $i -lt $screens.Count; $i++) {
        $b = $screens[$i].Bounds
        $o += @{ index = $i; x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height; primary = [bool]$screens[$i].Primary }
      }
      return ,$o
    }
    'screenshot' {
      $screens = Get-Screens
      $cur = [System.Windows.Forms.Cursor]::Position
      if ($null -ne $req.monitor) {
        $idx = [int]$req.monitor
      } else {
        $idx = 0
        for ($i = 0; $i -lt $screens.Count; $i++) { if ($screens[$i].Bounds.Contains($cur)) { $idx = $i; break } }
      }
      if ($idx -lt 0 -or $idx -ge $screens.Count) { throw "Monitor $idx non esiste (indici validi 0-$($screens.Count - 1))" }
      $scr = $screens[$idx]
      $b = $scr.Bounds
      $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($b.X, $b.Y, 0, 0, $b.Size)
      $g.Dispose()
      $k = [Math]::Min(1.0, 1366.0 / [Math]::Max($b.Width, $b.Height))
      $sw = [int][Math]::Round($b.Width * $k)
      $sh = [int][Math]::Round($b.Height * $k)
      if ($k -lt 1.0) {
        $small = New-Object System.Drawing.Bitmap $sw, $sh
        $g2 = [System.Drawing.Graphics]::FromImage($small)
        $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g2.DrawImage($bmp, 0, 0, $sw, $sh)
        $g2.Dispose()
        $bmp.Dispose()
        $bmp = $small
      }
      $ms = New-Object System.IO.MemoryStream
      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $b64 = [Convert]::ToBase64String($ms.ToArray())
      $ms.Dispose()
      $bmp.Dispose()
      return @{
        mon = $idx; primary = [bool]$scr.Primary
        rect = @{ x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height }
        sw = $sw; sh = $sh; png = $b64
        cursor = @{ x = $cur.X; y = $cur.Y; inside = [bool]$b.Contains($cur) }
      }
    }
    'move' {
      [G]::MoveTo([int]$req.x, [int]$req.y)
      return @{}
    }
    'click' {
      [G]::MoveTo([int]$req.x, [int]$req.y)
      [G]::Click([string]$req.button, [bool]$req.double)
      return @{}
    }
    'drag' {
      [G]::MoveTo([int]$req.x1, [int]$req.y1)
      [G]::MouseEv(0x0002, 0)
      [System.Threading.Thread]::Sleep(80)
      [G]::MoveTo([int]$req.x2, [int]$req.y2)
      [System.Threading.Thread]::Sleep(80)
      [G]::MouseEv(0x0004, 0)
      return @{}
    }
    'scroll' {
      [G]::MoveTo([int]$req.x, [int]$req.y)
      [G]::MouseEv(0x0800, ([int]$req.amount) * 120)
      return @{}
    }
    'type' {
      [G]::TypeText([string]$req.text, [int]$req.delay)
      return @{}
    }
    'key' {
      Press-Combo ([string]$req.combo)
      return @{}
    }
    'windows' {
      $o = @()
      foreach ($w in [G]::ListWindows()) {
        $o += @{ hwnd = $w.hwnd; title = $w.title; process = $w.proc; pid = $w.pid; x = $w.x; y = $w.y; w = $w.w; h = $w.h; minimized = $w.minimized }
      }
      return ,$o
    }
    'focus' {
      $target = $null
      $title = ''
      if ($null -ne $req.hwnd) {
        $target = New-Object System.IntPtr ([long]$req.hwnd)
      } else {
        $t = ([string]$req.title_contains).ToLower()
        $w = [G]::ListWindows() | Where-Object { $_.title.ToLower().Contains($t) } | Select-Object -First 1
        if (-not $w) { throw "Nessuna finestra visibile con titolo contenente '$($req.title_contains)'" }
        $target = New-Object System.IntPtr ([long]$w.hwnd)
        $title = $w.title
      }
      $ok = [G]::Focus($target)
      return @{ focused = [bool]$ok; title = $title }
    }
    'open' {
      Start-Process -FilePath ([string]$req.path)
      return @{}
    }
    default { throw "Operazione GUI sconosciuta: $($req.op)" }
  }
}

function Write-Reply($o) {
  [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 8))
  [Console]::Out.Flush()
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $res = Invoke-Op $req
    Write-Reply @{ id = $id; ok = $true; result = $res }
  } catch {
    Write-Reply @{ id = $id; ok = $false; error = $_.Exception.Message }
  }
}
