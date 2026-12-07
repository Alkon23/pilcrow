#[tauri::command]
pub fn list_system_fonts() -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        use std::collections::BTreeSet;
        use windows::Win32::{
            Foundation::LPARAM,
            Graphics::Gdi::{
                EnumFontFamiliesExW, GetDC, ReleaseDC, DEFAULT_CHARSET, LOGFONTW, TEXTMETRICW,
            },
        };

        unsafe extern "system" fn collect_family(
            font: *const LOGFONTW,
            _: *const TEXTMETRICW,
            _: u32,
            data: LPARAM,
        ) -> i32 {
            // GDI passes a valid font record and our set pointer during the synchronous call.
            let (face, families) =
                unsafe { (&(*font).lfFaceName, &mut *(data.0 as *mut BTreeSet<String>)) };
            let length = face
                .iter()
                .position(|&unit| unit == 0)
                .unwrap_or(face.len());
            let name = String::from_utf16_lossy(&face[..length]);
            if !name.is_empty() && !name.starts_with('@') {
                families.insert(name);
            }
            1
        }

        let query = LOGFONTW {
            lfCharSet: DEFAULT_CHARSET,
            ..Default::default()
        };
        let mut families = BTreeSet::<String>::new();
        // The screen DC is acquired, used, and released on the same thread.
        unsafe {
            let dc = GetDC(None);
            if dc.is_invalid() {
                return Err("Could not read Windows fonts.".into());
            }
            let data = LPARAM((&mut families as *mut BTreeSet<String>) as isize);
            EnumFontFamiliesExW(dc, &query, Some(collect_family), data, 0);
            ReleaseDC(None, dc);
        }
        Ok(families.into_iter().collect())
    }
    #[cfg(not(windows))]
    Err("System font listing is unavailable on this platform.".into())
}
