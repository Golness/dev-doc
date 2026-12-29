//! Versioned wire contracts. This crate is independent of domain storage and runtime processes.

pub mod control;
pub mod framing;
pub mod http;
pub mod openviking;

pub mod agents;
pub mod rule_display;
/// Version 42 adds revisioned workspace skill settings without credential material.
pub const VERSION: u32 = 42;
