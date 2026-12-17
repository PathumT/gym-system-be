import type { ServerResponse } from 'node:http';

export const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export async function programPdf(response: ServerResponse, kind: string, title: string, summary: string, sections: { title: string; lines: string[] }[]) {
  const { default: PDFDocument } = await import('pdfkit');
  const pdf = new PDFDocument({ size: 'A4', margin: 42 });
  response.setHeader('Content-Type', 'application/pdf');
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Content-Disposition', `attachment; filename="fitcore-${kind}.pdf"`);
  pdf.pipe(response);
  pdf.fontSize(19).text(title).moveDown(0.4);
  pdf.fontSize(10).text(summary).moveDown();
  for (const section of sections) {
    if (pdf.y > 680) pdf.addPage();
    pdf.fontSize(13).text(section.title).moveDown(0.25);
    for (const line of section.lines) pdf.fontSize(10).text(line);
    pdf.moveDown();
  }
  pdf.end();
}
