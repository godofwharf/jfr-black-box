use jfr_black_box::{HEADER, Result, scan};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Write},
};

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let usage = "jfr-black-box summary FILE | export FILE [TYPE] | report FILE > report.html\nOptional: vortex FILE DIRECTORY (--features vortex)";
    if args.first().is_some_and(|a| a == "--help" || a == "-h") {
        println!("{usage}");
        return Ok(());
    }
    let export = match args.as_slice() {
        #[cfg(feature = "vortex")]
        [cmd, input, path] if cmd == "vortex" => {
            return jfr_black_box::archive::write(File::open(input)?, path);
        }
        #[cfg(not(feature = "vortex"))]
        [cmd, _, _] if cmd == "vortex" => {
            return Err(format!("Enable this command with cargo build --features {cmd}").into());
        }
        [cmd, _] if cmd == "report" => false,
        [cmd, _] if cmd == "summary" => false,
        [cmd, _] | [cmd, _, _] if cmd == "export" => true,
        _ => return Err(usage.into()),
    };
    let mut counts = BTreeMap::<String, u64>::new();
    let mut out = io::BufWriter::new(io::stdout().lock());
    scan(File::open(&args[1])?, |chunk| {
        let mut pos = HEADER;
        while let Some(event) = chunk.next_event(&mut pos)? {
            if !export {
                if let Some(n) = counts.get_mut(event.name) {
                    *n += 1;
                } else {
                    counts.insert(event.name.into(), 1);
                }
            } else if args.get(2).is_none_or(|name| name == event.name) {
                writeln!(out, "{}", event.project()?)?;
            }
        }
        Ok(())
    })?;
    if args[0] == "report" {
        return report(counts, &mut out);
    }
    for (name, count) in counts {
        writeln!(out, "{name}\t{count}")?;
    }
    out.flush()?;
    Ok(())
}

fn report(counts: BTreeMap<String, u64>, out: &mut impl Write) -> Result<()> {
    let mut rows: Vec<_> = counts.into_iter().collect();
    rows.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
    let total: u64 = rows.iter().map(|(_, count)| count).sum();
    writeln!(out,"<!doctype html><html lang=en><meta charset=utf-8><title>Black Box | Recording summary</title>
        <style>body{{margin:3em auto;max-width:900px;font:16px system-ui;color:#24272c}}svg,table{{width:100%}}th,td{{padding:8px;text-align:left;border-bottom:1px solid #ddd}}td+td{{text-align:right}}header{{background:#181a1e;color:white;padding:12px 16px;border-left:6px solid #ff762e;font-weight:bold}}</style>
        <header>Black Box · Java Flight Recorder</header><h1>Recording summary</h1><p>{total} events across {} types</p>",rows.len())?;
    if let Some((_, max)) = rows.first() {
        writeln!(
            out,
            r#"<h2>Most frequent events</h2><svg viewBox="0 0 860 {}" role="img" aria-label="Event counts by rank">"#,
            rows.len().min(12) * 28
        )?;
        for (i, (name, count)) in rows.iter().take(12).enumerate() {
            let name = escape(name);
            let width = 420.0 * *count as f64 / *max as f64;
            writeln!(
                out,
                r##"<g transform="translate(0,{})"><title>{name}: {count}</title><svg width="310" height="28"><text y="19">{name}</text></svg><rect x="320" y="4" height="20" width="{width}" fill="#e65a12"/><text x="850" y="19" text-anchor="end">{count}</text></g>"##,
                i * 28
            )?;
        }
        writeln!(out, "</svg>")?;
    }
    writeln!(
        out,
        "<h2>All events</h2><table><tr><th>Rank</th><th>Event type</th><th>Count</th><th>Share</th></tr>"
    )?;
    for (i, (name, count)) in rows.into_iter().enumerate() {
        let name = escape(&name);
        writeln!(
            out,
            "<tr><td>{}</td><td>{name}</td><td>{count}</td><td>{:.2}%</td></tr>",
            i + 1,
            100.0 * count as f64 / total as f64
        )?;
    }
    writeln!(out, "</table></html>")?;
    out.flush()?;
    Ok(())
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
