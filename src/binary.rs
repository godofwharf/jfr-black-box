use crate::Result;

pub(crate) struct Cursor<'a>(pub &'a [u8]);

impl<'a> Cursor<'a> {
    pub fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, tail) = self.0.split_at_checked(n).ok_or("truncated JFR data")?;
        self.0 = tail;
        Ok(head)
    }
    pub fn byte(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    // JFR stores seven bits per byte except for the ninth, which holds all eight.
    pub fn int(&mut self) -> Result<u64> {
        let mut n = 0;
        for shift in (0..56).step_by(7) {
            let b = self.byte()?;
            n |= u64::from(b & 127) << shift;
            if b < 128 {
                return Ok(n);
            }
        }
        Ok(n | (u64::from(self.byte()?) << 56))
    }
    pub fn count(&mut self) -> Result<usize> {
        let n = usize::try_from(self.int()?)?;
        if n > self.0.len() {
            return Err("invalid JFR count".into());
        }
        Ok(n)
    }
    pub fn text(&mut self, tag: u8) -> Result<String> {
        if tag == 1 {
            return Ok(String::new());
        }
        let n = self.count()?;
        Ok(match tag {
            3 => String::from_utf8_lossy(self.take(n)?).into_owned(),
            4 => {
                let mut units = Vec::with_capacity(n);
                for _ in 0..n {
                    units.push(self.int()? as u16);
                }
                String::from_utf16_lossy(&units)
            }
            5 => self.take(n)?.iter().copied().map(char::from).collect(),
            _ => return Err(format!("unknown JFR string encoding {tag}").into()),
        })
    }
}

pub fn record(data: &[u8], offset: usize) -> Result<(usize, u64, Cursor<'_>)> {
    let bytes = data.get(offset..).ok_or("invalid record offset")?;
    let mut c = Cursor(bytes);
    let size = usize::try_from(c.int()?)?;
    let prefix = bytes.len() - c.0.len();
    let mut body = Cursor(bytes.get(prefix..size).ok_or("invalid record size")?);
    Ok((offset + size, body.int()?, body))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compressed_integers() {
        assert_eq!(Cursor(&[255; 9]).int().unwrap(), u64::MAX);
        assert_eq!(Cursor(&[128, 1]).int().unwrap(), 128);
        assert!(Cursor(&[128]).int().is_err());
    }
    #[test]
    fn string_encodings() {
        assert_eq!(Cursor(&[1, 233]).text(5).unwrap(), "é");
        assert_eq!(
            Cursor(&[2, 0xbd, 0xb0, 3, 0x80, 0xbc, 3]).text(4).unwrap(),
            "😀"
        );
    }
}
