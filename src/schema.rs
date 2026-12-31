use crate::{Result, binary::Cursor};
use std::collections::HashMap;

#[derive(Debug)]
pub struct Field {
    pub name: String,
    pub type_id: u64,
    pub pooled: bool,
    pub dimension: u8,
}

#[derive(Debug, Default)]
pub struct Type {
    pub name: String,
    pub simple: bool,
    pub fields: Vec<Field>,
}
pub type Schema = HashMap<u64, Type>;

fn symbol<'a>(c: &mut Cursor, pool: &'a [String]) -> Result<&'a str> {
    Ok(pool
        .get(usize::try_from(c.int()?)?)
        .ok_or("bad metadata symbol")?)
}

// Traverse the XML-like metadata tree, retaining only class and field declarations.
fn element(
    c: &mut Cursor,
    pool: &[String],
    types: &mut Schema,
    parent: Option<u64>,
    depth: u8,
) -> Result<()> {
    if depth > 64 {
        return Err("metadata nesting limit".into());
    }
    let tag = symbol(c, pool)?;
    let mut attrs = HashMap::new();
    for _ in 0..c.count()? {
        let key = symbol(c, pool)?;
        let value = symbol(c, pool)?;
        if matches!(tag, "class" | "field") {
            attrs.insert(key, value);
        }
    }
    let attr = |key| attrs.get(key).copied().ok_or("missing metadata attribute");
    let mut current = None;
    if tag == "class" {
        let id = attr("id")?.parse()?;
        let ty = Type {
            name: attr("name")?.into(),
            simple: attrs.contains_key("simpleType"),
            fields: vec![],
        };
        if types.insert(id, ty).is_some() {
            return Err("duplicate JFR type".into());
        }
        current = Some(id);
    } else if tag == "field" {
        let ty = types
            .get_mut(&parent.ok_or("field without class")?)
            .ok_or("unknown class")?;
        ty.fields.push(Field {
            name: attr("name")?.into(),
            type_id: attr("class")?.parse()?,
            pooled: attrs.get("constantPool") == Some(&"true"),
            dimension: attrs.get("dimension").unwrap_or(&"0").parse()?,
        });
    }
    for _ in 0..c.count()? {
        element(c, pool, types, current, depth + 1)?;
    }
    Ok(())
}

pub fn parse(mut c: Cursor) -> Result<Schema> {
    for _ in 0..3 {
        c.int()?;
    } // start ticks, duration, metadata id
    let mut pool = Vec::new();
    for _ in 0..c.count()? {
        let tag = c.byte()?;
        pool.push(if tag == 0 {
            String::new()
        } else {
            c.text(tag)?
        });
    }
    let mut types = Schema::new();
    element(&mut c, &pool, &mut types, None, 0)?;
    Ok(types)
}
