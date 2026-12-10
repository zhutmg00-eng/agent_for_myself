using System;
using System.Runtime.InteropServices;

public static class FusionPointer {
    [StructLayout(LayoutKind.Sequential)]
    public struct Point { public int X, Y; public Point(int x, int y) { X = x; Y = y; } }
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point point, uint flags);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    public static bool IsMinimized(long handle) { return IsIconic(new IntPtr(handle)); }
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    public static long RootWindow(long handle) { return GetAncestor(new IntPtr(handle), 2).ToInt64(); }
    delegate bool WindowVisitor(IntPtr window, IntPtr context);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, WindowVisitor visitor, IntPtr context);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr window, uint objectId, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out object value);
    public static object[] SpreadsheetWindowObjects(long handle) {
        IntPtr target = new IntPtr(handle);
        uint processId;
        if (RootWindow(handle) != handle || GetWindowThreadProcessId(target, out processId) == 0)
            return new object[0];
        bool wps;
        using (var process = System.Diagnostics.Process.GetProcessById((int)processId)) {
            string name = process.ProcessName.ToLowerInvariant();
            wps = name == "wps" || name == "et";
            if (name != "excel" && !wps) return new object[0];
        }
        var results = new System.Collections.Generic.List<object>();
        int visited = 0;
        WindowVisitor visitor = delegate(IntPtr child, IntPtr unused) {
            if (++visited > 256 || results.Count >= 12) return false;
            uint childProcess;
            if (GetWindowThreadProcessId(child, out childProcess) == 0 || GetAncestor(child, 2) != target) return true;
            if (childProcess != processId) {
                if (!wps) return true;
                // WPS hosts the visible frame in wps.exe and its sheet in an et.exe child.
                try {
                    using (var sheetProcess = System.Diagnostics.Process.GetProcessById((int)childProcess)) {
                        if (!String.Equals(sheetProcess.ProcessName, "et", StringComparison.OrdinalIgnoreCase)) return true;
                    }
                } catch (ArgumentException) { return true; }
            }
            Guid iid = new Guid("00020400-0000-0000-C000-000000000046"); // IDispatch
            object result;
            if (AccessibleObjectFromWindow(child, 0xfffffff0, ref iid, out result) == 0 && result != null)
                results.Add(result); // OBJID_NATIVEOM, not a click or UI Automation write
            return true;
        };
        visitor(target, IntPtr.Zero);
        EnumChildWindows(target, visitor, IntPtr.Zero);
        return results.ToArray();
    }
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr window, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [StructLayout(LayoutKind.Sequential)]
    struct Keyboard { public ushort Key, Scan; public uint Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public int X,Y; public uint Data, Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Explicit)]
    struct Payload { [FieldOffset(0)] public Keyboard Key; [FieldOffset(0)] public Mouse Mouse; }
    [StructLayout(LayoutKind.Sequential)]
    struct Input { public uint Kind; public Payload Value; }
    [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, Input[] events, int size);

    public static void TypeText(string text, long handle) {
        // Text goes through VK_PACKET as UTF-16, independent of keyboard layout
        // and the active IME. Newline and tab retain normal keyboard semantics.
        text = text.Replace("\r\n", "\n");
        foreach (char ch in text) {
            if (handle != 0) RequireFocus(handle);
            ushort key = ch == '\n' || ch == '\r' ? (ushort)13 : ch == '\t' ? (ushort)9 : (ushort)0;
            Input down = new Input();
            down.Kind = 1;
            down.Value.Key.Key = key;
            down.Value.Key.Scan = key == 0 ? (ushort)ch : (ushort)0;
            down.Value.Key.Flags = key == 0 ? 4u : 0u;
            Input up = down;
            up.Value.Key.Flags |= 2;
            if (SendInput(2, new Input[] { down, up }, Marshal.SizeOf(typeof(Input))) != 2)
                throw new InvalidOperationException("Windows 拒绝键盘输入");
        }
    }

    public static void RequireScreen(int x, int y) {
        if (MonitorFromPoint(new Point(x, y), 0) == IntPtr.Zero)
            throw new ArgumentException("坐标位于活动显示器之外");
    }
    public static void RequireTarget(long handle, int x, int y) {
        RequireScreen(x, y);
        if (handle != 0 && GetAncestor(WindowFromPoint(new Point(x, y)), 2).ToInt64() != handle)
            throw new InvalidOperationException("目标位置未命中指定窗口");
    }
    public static void RequireFocus(long handle) {
        if (GetForegroundWindow().ToInt64() != handle)
            throw new InvalidOperationException("目标窗口已失去焦点，键盘输入已取消");
    }
    public static void Move(int x, int y) {
        RequireScreen(x, y);
        Point actual;
        if (!SetCursorPos(x, y) || !GetCursorPos(out actual) || actual.X != x || actual.Y != y)
            throw new InvalidOperationException("鼠标未能到达指定的屏幕像素");
    }
    static bool IsCaption(IntPtr window, Point point) {
        if (GetAncestor(WindowFromPoint(point), 2) != window) return false;
        IntPtr hit;
        int packed = (point.X & 0xffff) | (point.Y << 16);
        return SendMessageTimeout(window, 0x84, IntPtr.Zero, new IntPtr(packed), 2, 80, out hit) != IntPtr.Zero && hit.ToInt64() == 2;
    }
    public static void ActivateCaption(IntPtr window) {
        Point previous;
        Rect bounds;
        if (!GetCursorPos(out previous) || !GetWindowRect(window, out bounds)) return;
        // Never disturb a mouse gesture or click a client control, caption button or overlay.
        foreach (int key in new int[] { 1, 2, 4, 5, 6 }) if (GetAsyncKeyState(key) < 0) return;
        SetWindowPos(window, IntPtr.Zero, 0, 0, 0, 0, 0x13); // top, no move/size/activate
        for (int y = 8; y <= 48; y += 8) {
            Point p = new Point(bounds.Left + (bounds.Right - bounds.Left) / 2, bounds.Top + y);
            if (!IsCaption(window, p)) continue;
            Move(p.X, p.Y);
            try {
                if (!IsCaption(window, p)) return;
                mouse_event(2, 0, 0, 0, UIntPtr.Zero);
                mouse_event(4, 0, 0, 0, UIntPtr.Zero);
            } finally {
                Point actual;
                if (GetCursorPos(out actual) && actual.X == p.X && actual.Y == p.Y)
                    SetCursorPos(previous.X, previous.Y);
            }
            return;
        }
    }
}
