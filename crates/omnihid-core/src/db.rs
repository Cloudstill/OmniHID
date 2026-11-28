use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde::Deserialize;

use crate::model::{ConflictWarning, DeviceCategory, HidEndpointInfo, WebHidFallback};

#[derive(Debug, Clone, Deserialize)]
struct ConflictsFile {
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

impl DeviceDatabase {
    /// Loads conflict rules and Tier 3 WebHID directory from the given `device-db` directory.
    /// Falls back gracefully to built-in defaults if files are missing.
    pub fn load_from_dir(db_dir: impl AsRef<Path>) -> Self {
        let root = db_dir.as_ref();
        let mut db = Self::default();

        let conflicts_path = root.join("conflicts.json");
        if let Ok(raw) = fs::read_to_string(&conflicts_path) {
            if let Ok(parsed) = serde_json::from_str::<ConflictsFile>(&raw) {
                db.conflict_rules = parsed
                    .conflicts
                    .into_iter()
                    .map(|r| ConflictRule {
                        vendor: r.vendor,
                        vids: r.vids.iter().filter_map(|v| parse_hex_u16(v)).collect(),
                        driver_name: r.driver_name,
                        processes: r.processes,
                        advice: r.advice,
                    })
                    .collect();
            }
        }

        let vendors_path = root.join("webhid-directory").join("vendors.json");
        if let Ok(raw) = fs::read_to_string(&vendors_path) {
            if let Ok(parsed) = serde_json::from_str::<WebHidDirectoryFile>(&raw) {
                db.webhid_entries = parsed
                    .entries
                    .into_iter()
                    .map(|e| WebHidDirectoryEntry {
                        id: e.id,
                        vendor: e.vendor,
                        label: e.label,
                        category: e.category,
                        match_usage_page: e.match_usage_page.as_deref().and_then(parse_hex_u16),
                        match_usage: e.match_usage.as_deref().and_then(parse_hex_u16),
                        vids: e.vids.iter().filter_map(|v| parse_hex_u16(v)).collect(),
                        url: e.url,
                        allowed_origins: e.allowed_origins,
                    })
                    .collect();
            }
        }

        db
    }

    pub fn match_webhid(&self, vid: u16, endpoints: &[HidEndpointInfo]) -> Option<WebHidFallback> {
        // Prefer explicit VID match first
        for entry in &self.webhid_entries {
            if !entry.vids.is_empty() && entry.vids.contains(&vid) {
                return Some(WebHidFallback {
                    id: entry.id.clone(),
                    vendor: entry.vendor.clone(),
                    label: entry.label.clone(),
                    url: entry.url.clone(),
                    allowed_origins: entry.allowed_origins.clone(),
                });
            }
        }
        // Fallback to UsagePage/Usage match (e.g. VIA 0xFF60 / 0x0061)
        for entry in &self.webhid_entries {
            if let Some(up) = entry.match_usage_page {
                let matched = endpoints.iter().any(|ep| {
                    ep.usage_page == up && entry.match_usage.map_or(true, |u| ep.usage == u)
                });
                if matched {
                    return Some(WebHidFallback {
                        id: entry.id.clone(),
                        vendor: entry.vendor.clone(),
                        label: entry.label.clone(),
                        url: entry.url.clone(),
                        allowed_origins: entry.allowed_origins.clone(),
                    });
                }
            }
        }
        None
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
