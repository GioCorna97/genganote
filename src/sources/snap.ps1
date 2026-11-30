# Affianca la finestra "sotto" al pannello GengaNote (modalità 2): la sposta nei 2/3 a sinistra dello schermo
# e poi la rimette com'era. Processo persistente: legge comandi da stdin, una riga per comando.
#   <id>|dock|<xFisicoBordoSinistroPannello>|<yFisicoCentroPannello>|<pidDaEscludere>  -> <id>|<stato> | NONE | ERR ...
#   <id>|restore|<stato>                                                              -> <id>|OK | SKIP | ERR ...
# Coordinate in pixel fisici (il processo è per-monitor DPI aware).
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class GSnap {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT { public int length; public int flags; public int showCmd; public POINT ptMin; public POINT ptMax; public RECT rcNormal; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT v, int s);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint f);
  [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] static extern bool SetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT p, uint f);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO i);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);

  static void Dpi() { try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { } } // PER_MONITOR_AWARE_V2

  static readonly string[] SkipClass = { "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Windows.UI.Core.CoreWindow", "XamlExplorerHostIslandWindow", "TopLevelWindowForOverflowXamlIsland" };

  // prima finestra "normale" in ordine Z (dall'alto) sullo stesso monitor del pannello, esclusa GengaNote
  public static IntPtr Find(int px, int py, int excludePid) {
    POINT pt; pt.X = px; pt.Y = py;
    IntPtr mon = MonitorFromPoint(pt, 2);
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == (uint)excludePid) return true;
      if (GetWindow(h, 4) != IntPtr.Zero) return true; // finestre con owner (dialog, popup)
      long ex = GetWindowLongPtr(h, -20).ToInt64();
      if ((ex & 0x80) != 0 || (ex & 0x8) != 0 || (ex & 0x08000000) != 0) return true; // tool window, sempre in primo piano, noactivate
      int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // nascoste (altri desktop, app UWP sospese)
      if (GetWindowTextLength(h) == 0) return true;
      var sb = new StringBuilder(256); GetClassName(h, sb, 256);
      if (Array.IndexOf(SkipClass, sb.ToString()) >= 0) return true;
      if (MonitorFromWindow(h, 2) != mon) return true;
      found = h; return false;
    }, IntPtr.Zero);
    return found;
  }

  public static string Dock(int panelLeft, int py, int excludePid) {
    Dpi();
    IntPtr h = Find(panelLeft + 10, py, excludePid);
    if (h == IntPtr.Zero) return "NONE";
    var wp = new WINDOWPLACEMENT(); wp.length = Marshal.SizeOf(wp);
    GetWindowPlacement(h, ref wp);
    POINT pt; pt.X = panelLeft + 10; pt.Y = py;
    var mi = new MONITORINFO(); mi.cbSize = Marshal.SizeOf(mi);
    GetMonitorInfo(MonitorFromPoint(pt, 2), ref mi);
    if (IsZoomed(h)) ShowWindow(h, 9); // SW_RESTORE: una finestra massimizzata ignorerebbe il ridimensionamento
    // bordi invisibili di Windows 10/11: GetWindowRect è più grande di quello che si vede
    RECT wr, fr; GetWindowRect(h, out wr);
    int dl = 0, dt = 0, dr = 0, db = 0;
    if (DwmGetWindowAttribute(h, 9, out fr, Marshal.SizeOf(typeof(RECT))) == 0) { dl = fr.L - wr.L; dt = fr.T - wr.T; dr = wr.R - fr.R; db = wr.B - fr.B; }
    int L = mi.rcWork.L, T = mi.rcWork.T, R = Math.Min(panelLeft, mi.rcWork.R), B = mi.rcWork.B;
    if (R - L < 200) return "NONE";
    SetWindowPos(h, IntPtr.Zero, L - dl, T - dt, (R - L) + dl + dr, (B - T) + dt + db, 0x0004 | 0x0010); // NOZORDER | NOACTIVATE
    RECT now; GetWindowRect(h, out now);
    return string.Join(",", new long[] { h.ToInt64(), wp.flags, wp.showCmd, wp.rcNormal.L, wp.rcNormal.T, wp.rcNormal.R, wp.rcNormal.B, now.L, now.T, now.R, now.B });
  }

  // rimette la finestra com'era, ma solo se nel frattempo non l'hai spostata/ridimensionata tu
  public static string Restore(string state) {
    Dpi();
    var p = state.Split(',');
    IntPtr h = new IntPtr(long.Parse(p[0]));
    if (!IsWindow(h)) return "SKIP";
    RECT now; GetWindowRect(h, out now);
    if (Math.Abs(now.L - int.Parse(p[7])) > 4 || Math.Abs(now.T - int.Parse(p[8])) > 4 || Math.Abs(now.R - int.Parse(p[9])) > 4 || Math.Abs(now.B - int.Parse(p[10])) > 4) return "SKIP";
    var wp = new WINDOWPLACEMENT(); wp.length = Marshal.SizeOf(wp);
    GetWindowPlacement(h, ref wp);
    wp.flags = int.Parse(p[1]); wp.showCmd = int.Parse(p[2]);
    if (wp.showCmd == 2 || wp.showCmd == 6 || wp.showCmd == 7) wp.showCmd = 1; // mai minimizzare (3 = era massimizzata: torna così)
    wp.rcNormal.L = int.Parse(p[3]); wp.rcNormal.T = int.Parse(p[4]); wp.rcNormal.R = int.Parse(p[5]); wp.rcNormal.B = int.Parse(p[6]);
    SetWindowPlacement(h, ref wp);
    return "OK";
  }
}
'@

[Console]::Out.WriteLine('ready'); [Console]::Out.Flush()
while ($true) {
  $l = [Console]::In.ReadLine()
  if ($null -eq $l) { break }
  $p = $l.Split('|')
  $r = ''
  try {
    switch ($p[1]) {
      'dock'    { $r = [GSnap]::Dock([int]$p[2], [int]$p[3], [int]$p[4]) }
      'restore' { $r = [GSnap]::Restore($p[2]) }
      default   { $r = 'ERR comando' }
    }
  } catch { $r = 'ERR ' + ($_.Exception.Message -replace '[\r\n|]', ' ') }
  [Console]::Out.WriteLine("$($p[0])|$r"); [Console]::Out.Flush()
}
