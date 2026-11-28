use std::collections::VecDeque;
use thiserror::Error;

use crate::model::HidEndpointInfo;

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("HID device access conflict (likely locked by official driver): {0}")]
    ConflictLocked(String),
    #[error("HID device not found or disconnected: {0}")]
    NotFound(String),
    #[error("HID operation timed out after {0}ms")]
    Timeout(u32),
    #[error("HID device is currently leased to WebHID container")]
    LeasedToWebHid,
    #[error("I/O error: {0}")]
    Io(String),
}

pub type TransportResult<T> = Result<T, TransportError>;

/// Abstract HID I/O transport allowing seamless swapping between real Win32/OS handles
/// and deterministic MockHidTransport for unit testing & golden packet replay.
pub trait HidTransport: Send {
    fn endpoint(&self) -> &HidEndpointInfo;
    fn write_report(&mut self, data: &[u8]) -> TransportResult<usize>;
    fn read_report_timeout(&mut self, buf: &mut [u8], timeout_ms: u32) -> TransportResult<usize>;
    fn send_feature_report(&mut self, data: &[u8]) -> TransportResult<()>;
    fn get_feature_report(&mut self, buf: &mut [u8]) -> TransportResult<usize>;
}

/// Deterministic in-memory mock transport for CI testing without physical hardware.
#[derive(Debug)]
pub struct MockHidTransport {
    endpoint: HidEndpointInfo,
    pub written_reports: Vec<Vec<u8>>,
    pub sent_features: Vec<Vec<u8>>,
    queued_reads: VecDeque<TransportResult<Vec<u8>>>,
    queued_features: VecDeque<TransportResult<Vec<u8>>>,
}

impl MockHidTransport {
    pub fn new(endpoint: HidEndpointInfo) -> Self {
        Self {
            endpoint,
            written_reports: Vec::new(),
            sent_features: Vec::new(),
            queued_reads: VecDeque::new(),
            queued_features: VecDeque::new(),
        }
    }

    pub fn push_read_response(&mut self, bytes: Vec<u8>) {
        self.queued_reads.push_back(Ok(bytes));
    }

    pub fn push_read_timeout(&mut self, ms: u32) {
        self.queued_reads.push_back(Err(TransportError::Timeout(ms)));
    }

    pub fn push_feature_response(&mut self, bytes: Vec<u8>) {
        self.queued_features.push_back(Ok(bytes));
    }
}

impl HidTransport for MockHidTransport {
    fn endpoint(&self) -> &HidEndpointInfo {
        &self.endpoint
    }

    fn write_report(&mut self, data: &[u8]) -> TransportResult<usize> {
        self.written_reports.push(data.to_vec());
        Ok(data.len())
    }

    fn read_report_timeout(&mut self, buf: &mut [u8], timeout_ms: u32) -> TransportResult<usize> {
        match self.queued_reads.pop_front() {
            Some(Ok(bytes)) => {
                let n = bytes.len().min(buf.len());
                buf[..n].copy_from_slice(&bytes[..n]);
                Ok(n)
            }
            Some(Err(err)) => Err(err),
            None => Err(TransportError::Timeout(timeout_ms)),
        }
    }

    fn send_feature_report(&mut self, data: &[u8]) -> TransportResult<()> {
        self.sent_features.push(data.to_vec());
        Ok(())
    }

    fn get_feature_report(&mut self, buf: &mut [u8]) -> TransportResult<usize> {
        match self.queued_features.pop_front() {
            Some(Ok(bytes)) => {
                let n = bytes.len().min(buf.len());
                buf[..n].copy_from_slice(&bytes[..n]);
                Ok(n)
            }
            Some(Err(err)) => Err(err),
            None => Err(TransportError::Timeout(500)),
        }
    }
}
