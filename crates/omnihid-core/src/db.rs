use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde::Deserialize;

use crate::model::{ConflictWarning, DeviceCategory, HidEndpointInfo, WebHidFallback};

#[derive(Debug, Clone, Deserialize)]
struct ConflictsFile {
    schema_version: u32,
    conflicts: Vec<ConflictRuleRaw>,
}

#[derive(Debug, Clone, Deserialize)]
struct ConflictRuleRaw {
    vendor: String,
    vids: Vec<String>,
    driver_name: String,
    processes: Vec<String>,
    advice: String,
}

#[derive(Debug, Clone)]
pub struct ConflictRule {
    pub vendor: String,
    pub vids: Vec<u16>,
    pub driver_name: String,
    pub processes: Vec<String>,
    pub advice: String,
}

#[derive(Debug, Clone, Deserialize)]
struct WebHidDirectoryFile {
    schema_version: u32,
    entries: Vec<WebHidEntryRaw>,
}

#[derive(Debug, Clone, Deserialize)]
struct WebHidEntryRaw {
    id: String,
    vendor: String,
    label: String,
    category: DeviceCategory,
    match_usage_page: Option<String>,
    match_usage: Option<String>,
    #[serde(default)]
    vids: Vec<String>,
    url: String,
    allowed_origins: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct WebHidDirectoryEntry {
    pub id: String,
    pub vendor: String,
    pub label: String,
    pub category: DeviceCategory,
    pub match_usage_page: Option<u16>,
    pub match_usage: Option<u16>,
    pub vids: Vec<u16>,
    pub url: String,
    pub allowed_origins: Vec<String>,
}

#[derive(Debug, Default, Clone)]
pub struct DeviceDatabase {
    pub conflict_rules: Vec<ConflictRule>,
    pub webhid_entries: Vec<WebHidDirectoryEntry>,
}

pub fn parse_hex_u16(input: &str) -> Option<u16> {
    let trimmed = input.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        u16::from_str_radix(hex, 16).ok()
    } else {
        trimmed.parse::<u16>().ok()
    }
}

fn parse_u16(field: &str, value: &str) -> Result<u16, String> {
    parse_hex_u16(value).ok_or_else(|| format!("{field} has invalid u16 value '{value}'"))
}

fn check_schema(version: u32) -> Result<(), String> {
    if version == 1 {
        Ok(())
    } else {
        Err(format!("unsupported schema_version {version}; expected 1"))
    }
}

fn parse_conflicts(raw: &str) -> Result<Vec<ConflictRule>, String> {
    let file: ConflictsFile = serde_json::from_str(raw).map_err(|error| error.to_string())?;
    check_schema(file.schema_version)?;
    file.conflicts
        .into_iter()
        .enumerate()
        .map(|(index, entry)| {
            if entry.vids.is_empty()
                || entry.processes.is_empty()
                || entry.processes.iter().any(|p| p.trim().is_empty())
            {
                return Err(format!(
                    "conflicts[{index}] requires at least one VID and nonempty process names"
                ));
            }
            let vids = entry
                .vids
                .iter()
                .map(|value| parse_u16(&format!("conflicts[{index}].vids"), value))
                .collect::<Result<_, _>>()?;
            Ok(ConflictRule {
                vendor: entry.vendor,
                vids,
                driver_name: entry.driver_name,
                processes: entry.processes,
                advice: entry.advice,
            })
        })
        .collect()
}

fn parse_webhid(raw: &str) -> Result<Vec<WebHidDirectoryEntry>, String> {
    let file: WebHidDirectoryFile = serde_json::from_str(raw).map_err(|error| error.to_string())?;
    check_schema(file.schema_version)?;
    let mut ids = HashSet::new();
    file.entries
        .into_iter()
        .map(|entry| {
            let id = entry.id;
            if id.trim().is_empty() || id.trim() != id || !ids.insert(id.clone()) {
                return Err(format!("invalid or duplicate WebHID entry ID '{id}'"));
            }
            let match_usage_page = entry
                .match_usage_page
                .as_deref()
                .map(|value| parse_u16(&format!("{id}.match_usage_page"), value))
                .transpose()?;
            let match_usage = entry
                .match_usage
                .as_deref()
                .map(|value| parse_u16(&format!("{id}.match_usage"), value))
                .transpose()?;
            let vids = entry
                .vids
                .iter()
                .map(|value| parse_u16(&format!("{id}.vids"), value))
                .collect::<Result<Vec<_>, _>>()?;
            if match_usage.is_some() && match_usage_page.is_none() {
                return Err(format!("{id}.match_usage requires match_usage_page"));
            }
            if vids.is_empty() && match_usage_page.is_none() {
                return Err(format!("{id} requires a VID or a usage page"));
            }
            if entry.allowed_origins.is_empty()
                || entry
                    .allowed_origins
                    .iter()
                    .any(|origin| origin.trim().is_empty())
            {
                return Err(format!("{id} requires nonempty allowed_origins"));
            }
            Ok(WebHidDirectoryEntry {
                id,
                vendor: entry.vendor,
                label: entry.label,
                category: entry.category,
                match_usage_page,
                match_usage,
                vids,
                url: entry.url,
                allowed_origins: entry.allowed_origins,
            })
        })
        .collect()
}

fn read_db_file<T>(
    path: &Path,
    parse: impl FnOnce(&str) -> Result<T, String>,
) -> Result<T, String> {
    fs::read_to_string(path)
        .map_err(|error| error.to_string())
        .and_then(|raw| parse(&raw))
        .map_err(|error| format!("{}: {error}", path.display()))
}

impl DeviceDatabase {
    /// Load each file independently, retaining the valid file if its sibling is unavailable.
    pub fn load_from_dir(db_dir: impl AsRef<Path>) -> Self {
        let (database, _) = Self::load_with_diagnostics(db_dir);
        database
    }

    /// Validate using the same typed parser as runtime discovery.
    pub fn load_with_diagnostics(db_dir: impl AsRef<Path>) -> (Self, Vec<String>) {
        let root = db_dir.as_ref();
        let mut db = Self::default();
        let mut errors = Vec::new();
        match read_db_file(&root.join("conflicts.json"), parse_conflicts) {
            Ok(rules) => db.conflict_rules = rules,
            Err(error) => errors.push(error),
        }
        match read_db_file(
            &root.join("webhid-directory").join("vendors.json"),
            parse_webhid,
        ) {
            Ok(entries) => db.webhid_entries = entries,
            Err(error) => errors.push(error),
        }
        (db, errors)
    }

    pub fn match_webhid(&self, vid: u16, endpoints: &[HidEndpointInfo]) -> Option<WebHidFallback> {
        let mut best = None;
        let mut best_rank = None;
        for entry in &self.webhid_entries {
            let explicit_vid = !entry.vids.is_empty();
            if explicit_vid && !entry.vids.contains(&vid) {
                continue;
            }
            let rank = match entry.match_usage_page {
                Some(page)
                    if endpoints.iter().any(|endpoint| {
                        endpoint.vid == vid
                            && endpoint.usage_page == page
                            && entry
                                .match_usage
                                .map_or(true, |usage| endpoint.usage == usage)
                    }) =>
                {
                    (explicit_vid, true, entry.match_usage.is_some())
                }
                None if explicit_vid && entry.match_usage.is_none() => (true, false, false),
                _ => continue,
            };

            // Preserve explicit VID precedence, then prefer matching interface evidence.
            // Equally specific entries do not prove which vendor owns this device.
            if best_rank.map_or(true, |previous| rank > previous) {
                best = Some(entry);
                best_rank = Some(rank);
            } else if best_rank == Some(rank) {
                best = None;
            }
        }
        best.map(|entry| WebHidFallback {
            id: entry.id.clone(),
            vendor: entry.vendor.clone(),
            label: entry.label.clone(),
            url: entry.url.clone(),
            allowed_origins: entry.allowed_origins.clone(),
        })
    }

    pub fn find_conflicts_for_vid(
        &self,
        vid: u16,
        running_process_names: &HashSet<String>,
    ) -> Option<ConflictWarning> {
        for rule in &self.conflict_rules {
            if rule.vids.contains(&vid) {
                let active: Vec<String> = rule
                    .processes
                    .iter()
                    .filter(|p| running_process_names.contains(&p.to_lowercase()))
                    .cloned()
                    .collect();
                if !active.is_empty() {
                    return Some(ConflictWarning {
                        vendor: rule.vendor.clone(),
                        driver_name: rule.driver_name.clone(),
                        running_processes: active,
                        advice: rule.advice.clone(),
                    });
                }
            }
        }
        None
    }

    pub fn find_all_active_conflicts(
        &self,
        running_process_names: &HashSet<String>,
    ) -> Vec<ConflictWarning> {
        self.conflict_rules
            .iter()
            .filter_map(|rule| {
                let active: Vec<String> = rule
                    .processes
                    .iter()
                    .filter(|p| running_process_names.contains(&p.to_lowercase()))
                    .cloned()
                    .collect();
                if active.is_empty() {
                    None
                } else {
                    Some(ConflictWarning {
                        vendor: rule.vendor.clone(),
                        driver_name: rule.driver_name.clone(),
                        running_processes: active,
                        advice: rule.advice.clone(),
                    })
                }
            })
            .collect()
    }
}

/// Known USB Vendor IDs for friendly fallback display when OS HID string is generic.
pub fn known_vendor_name(vid: u16) -> Option<&'static str> {
    match vid {
        0x046D => Some("Logitech"),
        0x1532 => Some("Razer"),
        0x1B1C => Some("Corsair"),
        0x1038 => Some("SteelSeries"),
        0x0B05 => Some("ASUS ROG"),
        0x3434 => Some("Keychron"),
        0x31E3 => Some("Wooting"),
        0x3554 | 0x373B => Some("ATK / VGN"),
        0x373E | 0x361D | 0x3837 => Some("MCHOSE"),
        0x260D => Some("Dareu"),
        0x19F5 => Some("NuPhy"),
        0x0951 | 0x03F0 => Some("HyperX / HP"),
        0x258A => Some("SINO WEALTH"),
        0x320F => Some("EVision / Custom Keyboard"),
        0x05AC => Some("Apple"),
        0x045E => Some("Microsoft"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choice(
        id: &str,
        vids: &[u16],
        page: Option<u16>,
        usage: Option<u16>,
    ) -> WebHidDirectoryEntry {
        WebHidDirectoryEntry {
            id: id.into(),
            vendor: "Example".into(),
            label: id.into(),
            category: DeviceCategory::Mouse,
            match_usage_page: page,
            match_usage: usage,
            vids: vids.to_vec(),
            url: "https://example.com".into(),
            allowed_origins: vec!["https://example.com".into()],
        }
    }

    fn endpoint(vid: u16, page: u16, usage: u16) -> HidEndpointInfo {
        HidEndpointInfo {
            path: "mock://metadata".into(),
            vid,
            pid: 0x0100,
            version_number: 1,
            usage_page: page,
            usage,
            interface_number: None,
            input_report_len: 0,
            output_report_len: 0,
            feature_report_len: 0,
            manufacturer: None,
            product: None,
            serial_number: None,
        }
    }

    #[test]
    fn tied_vid_never_uses_directory_order() {
        let vid = 0x373E;
        let mut db = DeviceDatabase {
            webhid_entries: vec![
                choice("mchose", &[vid], None, None),
                choice("lamzu", &[vid], None, None),
            ],
            ..DeviceDatabase::default()
        };
        assert!(db.match_webhid(vid, &[]).is_none());
        db.webhid_entries.reverse();
        assert!(db.match_webhid(vid, &[]).is_none());
    }

    #[test]
    fn matching_interface_disambiguates_in_either_order() {
        let vid = 0x373E;
        let ep = endpoint(vid, 0xff60, 0x61);
        let mut db = DeviceDatabase {
            webhid_entries: vec![
                choice("vendor-only", &[vid], None, None),
                choice("specific-interface", &[vid], Some(0xff60), Some(0x61)),
                choice("general-page", &[vid], Some(0xff60), None),
                choice("global-via", &[], Some(0xff60), Some(0x61)),
            ],
            ..DeviceDatabase::default()
        };
        for _ in 0..2 {
            assert_eq!(
                db.match_webhid(vid, std::slice::from_ref(&ep)).unwrap().id,
                "specific-interface"
            );
            db.webhid_entries.reverse();
        }
    }

    #[test]
    fn a_vid_scoped_interface_rule_is_not_a_global_fallback() {
        let via = endpoint(0xABCD, 0xff60, 0x61);
        let db = DeviceDatabase {
            webhid_entries: vec![
                choice("scoped", &[0x1234], Some(0xff60), Some(0x61)),
                choice("standard-via", &[], Some(0xff60), Some(0x61)),
            ],
            ..DeviceDatabase::default()
        };
        assert_eq!(
            db.match_webhid(via.vid, std::slice::from_ref(&via))
                .unwrap()
                .id,
            "standard-via"
        );
        assert!(db
            .match_webhid(0x1234, &[endpoint(0x1234, 0xff60, 0x62)])
            .is_none());
    }
}
