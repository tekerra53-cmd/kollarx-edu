import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { localParts, pool, q } from './core.js';
import { inSchool } from './portal-app.js';
import { loadSchool } from './engine.js';
import { classScope } from './routes.js';

const STAFF = inSchool('school_admin', 'attendance_officer', 'teacher');
const dayStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const range = z.object({ from: dayStr, to: dayStr, class_id: z.string().uuid().optional() });

export async function reportRoutes(app: FastifyInstance) {
  /** Live numbers for the dashboard. "absent" before closing time means "not yet checked in". */
  app.get('/dashboard/today', { preHandler: STAFF }, async (req) => {
    const school = await loadSchool(req.ctx.schoolId);
    const day = localParts(new Date(), school.timezone).day;
    const params: unknown[] = [req.ctx.schoolId, day];
    const scope = classScope(req.ctx, 's.class_id', params);
    const byClass = await q(pool,
      `select coalesce(c.name, 'Unassigned') as class, count(*)::int as registered,
              count(*) filter (where a.status in ('present','late'))::int as present,
              count(*) filter (where a.status = 'late')::int as late,
              count(*) filter (where a.status = 'excused')::int as excused,
              count(*) filter (where a.early_departure)::int as early_departures,
              count(*) filter (where a.check_out_at is not null)::int as checked_out
       from students s left join classes c on c.id = s.class_id left join attendance a on a.student_id = s.id and a.day = $2
       where s.school_id = $1 and s.status = 'active' and ${scope} group by 1 order by 1`, params);
    const t = byClass.reduce((acc, r) => {
      for (const k of ['registered', 'present', 'late', 'excused', 'early_departures', 'checked_out'] as const) acc[k] += r[k];
      return acc;
    }, { registered: 0, present: 0, late: 0, excused: 0, early_departures: 0, checked_out: 0 });
    const rp: unknown[] = [req.ctx.schoolId, day, school.timezone];
    const rscope = classScope(req.ctx, 's.class_id', rp);
    const recent = await q(pool,
      `select t.tapped_at, t.outcome, s.full_name, r.name as reader from tap_events t
       join students s on s.id = t.student_id join readers r on r.id = t.reader_id
       where t.school_id = $1 and (t.tapped_at at time zone $3)::date = $2::date and t.outcome in ('check_in','check_out') and ${rscope}
       order by t.tapped_at desc limit 20`, rp);
    return {
      day, totals: { ...t, absent: t.registered - t.present - t.excused, attendance_pct: t.registered ? Math.round((t.present / t.registered) * 1000) / 10 : 0 },
      by_class: byClass, recent,
    };
  });

  app.get('/reports/summary', { preHandler: STAFF }, async (req) => {
    const f = range.extend({ group: z.enum(['class', 'day', 'student', 'month']).default('class') }).parse(req.query);
    const params: unknown[] = [req.ctx.schoolId, f.from, f.to, f.class_id ?? null];
    const scope = classScope(req.ctx, 's.class_id', params);
    const key = { class: `coalesce(c.name, 'Unassigned')`, day: 'a.day::text', month: `to_char(a.day, 'YYYY-MM')`, student: `s.full_name || ' (' || s.student_no || ')'` }[f.group];
    return q(pool,
      `select ${key} as key,
              count(*) filter (where a.status = 'present')::int as present,
              count(*) filter (where a.status = 'late')::int as late,
              count(*) filter (where a.status = 'absent')::int as absent,
              count(*) filter (where a.status = 'excused')::int as excused,
              count(*) filter (where a.early_departure)::int as early_departures,
              round(100.0 * count(*) filter (where a.status in ('present','late')) / nullif(count(*), 0), 1)::float as attendance_pct
       from attendance a join students s on s.id = a.student_id left join classes c on c.id = s.class_id
       where a.school_id = $1 and a.day between $2 and $3 and ($4::uuid is null or s.class_id = $4) and ${scope}
       group by 1 order by 1`, params);
  });

  app.get('/reports/export', { preHandler: STAFF }, async (req, reply) => {
    const f = range.extend({ format: z.enum(['xlsx', 'pdf']) }).parse(req.query);
    const school = await loadSchool(req.ctx.schoolId);
    const params: unknown[] = [req.ctx.schoolId, f.from, f.to, f.class_id ?? null];
    const scope = classScope(req.ctx, 's.class_id', params);
    const rows = await q(pool,
      `select a.day, s.student_no, s.full_name, coalesce(c.name, '') as class, a.status, a.check_in_at, a.check_out_at, a.early_departure, a.source
       from attendance a join students s on s.id = a.student_id left join classes c on c.id = s.class_id
       where a.school_id = $1 and a.day between $2 and $3 and ($4::uuid is null or s.class_id = $4) and ${scope}
       order by a.day, c.name nulls last, s.full_name limit 50000`, params);
    const time = (d: Date | null) => (d ? localParts(d, school.timezone).hhmm : '');
    const table = rows.map((r) => [r.day, r.student_no, r.full_name, r.class, r.status, time(r.check_in_at), time(r.check_out_at), r.early_departure ? 'Yes' : '', r.source]);
    const head = ['Date', 'Student No', 'Name', 'Class', 'Status', 'In', 'Out', 'Left early', 'Source'];
    const name = `attendance_${f.from}_to_${f.to}`;

    if (f.format === 'xlsx') {
      const { default: ExcelJS } = await import('exceljs');
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Attendance');
      ws.addRow([`${school.name} — attendance ${f.from} to ${f.to}`]).font = { bold: true, size: 13 };
      ws.addRow([]);
      ws.addRow(head).font = { bold: true };
      table.forEach((r) => ws.addRow(r));
      ws.columns.forEach((c, i) => { c.width = [12, 14, 30, 14, 10, 8, 8, 10, 9][i]; });
      ws.views = [{ state: 'frozen', ySplit: 3 }];
      const buf = await wb.xlsx.writeBuffer();
      return reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .header('content-disposition', `attachment; filename="${name}.xlsx"`).send(Buffer.from(buf));
    }

    const { default: PDFDocument } = await import('pdfkit');
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36 });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    const done = new Promise<Buffer>((res) => doc.on('end', () => res(Buffer.concat(chunks))));
    const widths = [70, 80, 210, 90, 60, 45, 45, 60, 55];
    const drawRow = (cells: string[], bold = false) => {
      if (doc.y > doc.page.height - 60) { doc.addPage(); drawRow(head, true); }
      const y = doc.y;
      let x = doc.page.margins.left;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
      cells.forEach((c, i) => { doc.text(String(c), x, y, { width: widths[i] - 6, height: 11, ellipsis: true, lineBreak: false }); x += widths[i]; });
      doc.y = y + 14;
    };
    doc.font('Helvetica-Bold').fontSize(14).text(school.name);
    doc.font('Helvetica').fontSize(10).text(`Attendance report, ${f.from} to ${f.to}. ${rows.length} records.`);
    doc.moveDown();
    drawRow(head, true);
    table.forEach((r) => drawRow(r.map(String)));
    doc.end();
    return reply.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="${name}.pdf"`).send(await done);
  });
}
