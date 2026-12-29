//! Private pipe frames: a four-byte big-endian length followed by bounded UTF-8 JSON.

pub const MAX_FRAME_BYTES: usize = 64 * 1024;

use serde::{Serialize, de::DeserializeOwned};
use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Read one length-prefixed JSON frame; the limit counts payload bytes, excluding the header.
///
/// # Errors
/// Returns I/O errors for EOF or incomplete input and decoding errors for invalid JSON or sizes.
/// Failure or cancellation may leave a partially consumed frame; the caller must close the pipe
/// instead of attempting to resume frame decoding on the same stream.
pub async fn read_frame<T: DeserializeOwned>(
    input: &mut (impl AsyncRead + Unpin),
) -> io::Result<T> {
    let length = input.read_u32().await? as usize;
    if length == 0 || length > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid control frame size",
        ));
    }
    let mut bytes = vec![0; length];
    input.read_exact(&mut bytes).await?;
    serde_json::from_slice(&bytes).map_err(io::Error::other)
}

/// Write a complete bounded frame; the caller exclusively owns the output stream.
///
/// # Errors
/// Serialization and size errors occur before writing. I/O errors or cancellation can leave
/// partial output, so the caller must close the pipe. Success includes flushing the writer.
pub async fn write_frame<T: Serialize>(
    output: &mut (impl AsyncWrite + Unpin),
    message: &T,
) -> io::Result<()> {
    let bytes = serde_json::to_vec(message).map_err(io::Error::other)?;
    if bytes.is_empty() || bytes.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid control frame size",
        ));
    }
    let length = u32::try_from(bytes.len()).map_err(io::Error::other)?;
    output.write_u32(length).await?;
    output.write_all(&bytes).await?;
    output.flush().await
}
