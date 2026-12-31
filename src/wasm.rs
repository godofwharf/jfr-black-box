//! Worker ABI: positive row count for Arrow IPC, zero at EOF, negative for UTF-8 error.
use super::*;
use std::cell::RefCell;

#[derive(Default)]
struct Reader {
    input: Vec<u8>,
    chunk: Option<Chunk>,
    offset: usize,
    output: Vec<u8>,
}
thread_local! { static READER: RefCell<Reader> = RefCell::default(); }

#[unsafe(no_mangle)]
pub extern "C" fn allocate(len: usize) -> *mut u8 {
    READER.with_borrow_mut(|r| {
        *r = Reader::default();
        if !(HEADER..=MAX_CHUNK).contains(&len) {
            return std::ptr::null_mut();
        }
        r.input.resize(len, 0);
        r.input.as_mut_ptr()
    })
}
impl Reader {
    fn batch(&mut self, id: i32) -> Result<i32> {
        if self.chunk.is_none() {
            self.chunk = Some(Chunk::parse(std::mem::take(&mut self.input))?);
            self.offset = HEADER;
        }
        let chunk = self.chunk.as_ref().unwrap();
        self.output.clear();
        let Some(batch) = super::next_batch(chunk, &mut self.offset, id)? else {
            return Ok(0);
        };
        let mut writer =
            arrow_ipc::writer::StreamWriter::try_new(&mut self.output, &batch.schema())?;
        writer.write(&batch)?;
        writer.finish()?;
        Ok(batch.num_rows() as i32)
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn next_batch(id: i32) -> i32 {
    READER.with_borrow_mut(|r| match r.batch(id) {
        Ok(count) => count,
        Err(e) => {
            r.output = e.to_string().into_bytes();
            -1
        }
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    READER.with_borrow(|r| r.output.len())
}
#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    READER.with_borrow(|r| r.output.as_ptr())
}
