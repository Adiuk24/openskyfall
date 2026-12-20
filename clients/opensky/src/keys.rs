//! API keys live in Windows Credential Manager, target `OpenSky:<VENDOR>`.
//! They reach the brain only as environment variables, never on a command line or in a file.

pub const VENDORS: [&str; 5] = ["openai", "anthropic", "gemini", "openrouter", "deepseek"];

pub fn target(vendor: &str) -> String {
    format!("OpenSky:{}", vendor.to_uppercase())
}

/// The env var the brain reads for a vendor (first of its list in `providers.ts`).
pub fn env_name(vendor: &str) -> Option<&'static str> {
    Some(match vendor {
        "openai" => "OPENAI_API_KEY",
        "anthropic" => "ANTHROPIC_API_KEY",
        "gemini" => "GEMINI_API_KEY",
        "openrouter" => "OPENROUTER_API_KEY",
        "deepseek" => "DEEPSEEK_API_KEY",
        _ => return None,
    })
}

pub trait KeyStore {
    fn get(&self, vendor: &str) -> Option<String>;
    fn set(&self, vendor: &str, key: &str) -> Result<(), String>;
    fn delete(&self, vendor: &str);
}

/// The env a brain for `vendor` gets: only that vendor's key, so a stray key never leaves the PC.
pub fn brain_env(store: &dyn KeyStore, vendor: &str) -> Vec<(String, String)> {
    match (env_name(vendor), store.get(vendor)) {
        (Some(n), Some(k)) => vec![(n.into(), k)],
        _ => vec![],
    }
}

/// In memory, for tests.
#[derive(Default)]
pub struct MemStore(pub std::sync::Mutex<std::collections::HashMap<String, String>>);
impl KeyStore for MemStore {
    fn get(&self, v: &str) -> Option<String> {
        self.0.lock().unwrap().get(&target(v)).cloned()
    }
    fn set(&self, v: &str, k: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(target(v), k.into());
        Ok(())
    }
    fn delete(&self, v: &str) {
        self.0.lock().unwrap().remove(&target(v));
    }
}

#[cfg(windows)]
pub use win::CredStore;
#[cfg(windows)]
mod win {
    use super::*;
    use windows::Win32::Security::Credentials::*;
    use windows::core::PCWSTR;

    pub struct CredStore;
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }
    impl KeyStore for CredStore {
        fn get(&self, vendor: &str) -> Option<String> {
            let t = wide(&target(vendor));
            unsafe {
                let mut p: *mut CREDENTIALW = std::ptr::null_mut();
                CredReadW(PCWSTR(t.as_ptr()), CRED_TYPE_GENERIC, None, &mut p).ok()?;
                let c = &*p;
                let bytes = std::slice::from_raw_parts(c.CredentialBlob, c.CredentialBlobSize as usize);
                let key = String::from_utf8(bytes.to_vec()).ok();
                CredFree(p as *const _);
                key.filter(|k| !k.is_empty())
            }
        }
        fn set(&self, vendor: &str, key: &str) -> Result<(), String> {
            let mut t = wide(&target(vendor));
            let mut user = wide("OpenSky");
            let blob = key.as_bytes();
            let cred = CREDENTIALW {
                Type: CRED_TYPE_GENERIC,
                TargetName: windows::core::PWSTR(t.as_mut_ptr()),
                CredentialBlobSize: blob.len() as u32,
                CredentialBlob: blob.as_ptr() as *mut u8,
                Persist: CRED_PERSIST_LOCAL_MACHINE,
                UserName: windows::core::PWSTR(user.as_mut_ptr()),
                ..Default::default()
            };
            unsafe { CredWriteW(&cred, 0) }.map_err(|e| format!("could not save the key: {e}"))
        }
        fn delete(&self, vendor: &str) {
            let t = wide(&target(vendor));
            unsafe { CredDeleteW(PCWSTR(t.as_ptr()), CRED_TYPE_GENERIC, None).ok() };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn target_names_and_env_only_for_the_chosen_vendor() {
        assert_eq!(target("openai"), "OpenSky:OPENAI");
        let s = MemStore::default();
        s.set("openai", "sk-a").unwrap();
        s.set("anthropic", "sk-b").unwrap();
        assert_eq!(brain_env(&s, "openai"), vec![("OPENAI_API_KEY".to_string(), "sk-a".to_string())]);
        assert!(brain_env(&s, "free").is_empty());
        assert!(brain_env(&s, "ollama").is_empty());
        s.delete("openai");
        assert!(brain_env(&s, "openai").is_empty());
    }
}
