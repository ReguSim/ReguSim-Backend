import PDFDocument from 'pdfkit';
import type {
  ReportResponse,
  SimulationAssignmentResultResponse,
  SimulationStakeholderReactionResponse,
  StructuredReportResponse,
} from '../contracts/api-contract';
import type { ReportClaim, StakeholderStanceReason } from '../domain/model';
import { isLikelyEntityActorLabel } from '../domain/entity-projection';

const COLORS = {
  forest: '#123D35',
  forestSoft: '#E8F2EE',
  forestLine: '#B9D2C8',
  ink: '#172421',
  muted: '#5F6F6A',
  line: '#D9E2DE',
  surface: '#F7F9F8',
  warning: '#945C12',
  warningSoft: '#FFF4DC',
  danger: '#A33B32',
  dangerSoft: '#FCE9E6',
  info: '#28677A',
  infoSoft: '#E8F4F7',
  white: '#FFFFFF',
} as const;

const MARGIN = 48;
const FOOTER_HEIGHT = 42;
const CONTENT_BOTTOM_GAP = 60;

const stanceLabels: Record<SimulationStakeholderReactionResponse['stance'], string> = {
  supportive: 'Cenderung mendukung',
  neutral: 'Cenderung netral',
  concerned: 'Memerlukan perhatian',
  resistant: 'Potensi keberatan',
};

const stanceColors: Record<SimulationStakeholderReactionResponse['stance'], { foreground: string; background: string }> = {
  supportive: { foreground: COLORS.forest, background: COLORS.forestSoft },
  neutral: { foreground: COLORS.info, background: COLORS.infoSoft },
  concerned: { foreground: COLORS.warning, background: COLORS.warningSoft },
  resistant: { foreground: COLORS.danger, background: COLORS.dangerSoft },
};

const patternLabels: Record<string, string> = {
  obligation_vs_prohibition: 'Kewajiban berhadapan dengan larangan',
  incompatible_obligations: 'Kewajiban sulit dijalankan bersamaan',
  authority_overlap: 'Kewenangan antarotoritas beririsan',
  definition_inconsistency: 'Definisi perlu diselaraskan',
  reporting_duplication_or_inconsistency: 'Potensi duplikasi pelaporan',
  deadline_incompatibility: 'Tenggat pelaporan berbeda',
  scope_overlap: 'Ruang lingkup aturan beririsan',
  implementation_dependency_gap: 'Prasyarat implementasi belum selaras',
};

interface ReasonPair {
  stakeholderName: string;
  reason: StakeholderStanceReason;
}

export async function renderRiaPdf(report: ReportResponse): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const document = new PDFDocument({
      autoFirstPage: false,
      bufferPages: true,
      size: 'A4',
      margins: { top: 64, right: MARGIN, bottom: CONTENT_BOTTOM_GAP, left: MARGIN },
      info: {
        Title: sanitize(report.structured.title),
        Author: 'ReguSim NewGen',
        Subject: 'Draft Regulatory Impact Assessment untuk human review',
        Keywords: 'RIA, regulatory impact, Monte Carlo, evidence, ReguSim',
      },
      compress: true,
    });
    const chunks: Buffer[] = [];
    document.on('data', (chunk: Buffer) => chunks.push(chunk));
    document.on('error', reject);
    document.on('end', () => resolve(Buffer.concat(chunks)));

    renderCover(document, report);
    renderExecutiveSummary(document, report.structured);
    renderEntityResponses(document, report.structured);
    renderCoordinationReview(document, report.structured);
    renderObligationsAndTimeline(document, report.structured);
    renderUncertaintyAndReview(document, report.structured);
    renderEvidenceRegister(document, report.structured);
    renderTechnicalAppendix(document, report);
    addPageFooters(document);
    document.end();
  });
}

function renderCover(document: PDFKit.PDFDocument, report: ReportResponse): void {
  document.addPage();
  const { width, height } = document.page;
  document.rect(0, 0, width, 210).fill(COLORS.forest);
  document
    .fillColor(COLORS.white)
    .font('Helvetica-Bold')
    .fontSize(11)
    .text('REGUSIM NEWGEN', MARGIN, 42, { characterSpacing: 1.4 });
  drawPill(document, 'DRAFT - HUMAN REVIEW REQUIRED', MARGIN, 72, COLORS.warningSoft, COLORS.warning);
  document
    .fillColor(COLORS.white)
    .font('Helvetica-Bold')
    .fontSize(25)
    .text('Analisis Dampak Regulasi (RIA)', MARGIN, 108, { width: width - MARGIN * 2 });
  document
    .font('Helvetica')
    .fontSize(11)
    .fillColor('#D7E8E1')
    .text(sanitize(report.structured.scenario.name), MARGIN, 150, { width: width - MARGIN * 2, lineGap: 2 });

  document.y = 242;
  label(document, 'TUJUAN KEBIJAKAN');
  boxedParagraph(document, report.structured.scenario.policyObjective || 'Tujuan kebijakan belum diisi oleh analis.', COLORS.surface, COLORS.line);

  const reactions = reportReactions(report.structured);
  const highestRisk = [...reactions].sort((left, right) => right.modeledRisk - left.modeledRisk)[0];
  document.moveDown(0.5);
  label(document, 'SNAPSHOT ANALISIS');
  drawMetricGrid(document, [
    { value: `${report.structured.metrics.completedRuns.toLocaleString('id-ID')}`, label: 'run Monte Carlo selesai' },
    { value: `${reactions.length}`, label: 'entitas dianalisis' },
    { value: `${report.structured.evidenceIndex.length}`, label: 'passage evidence terindeks' },
    { value: highestRisk ? percent(highestRisk.modeledRisk) : 'N/A', label: 'risiko model tertinggi' },
  ]);

  document.moveDown(0.8);
  boxedParagraph(
    document,
    'Dokumen ini merangkum keluaran model dan evidence untuk membantu review. Posisi entitas bukan tanggapan resmi, kandidat overlap bukan kesimpulan konflik hukum, dan hasil simulasi bukan prediksi dunia nyata.',
    COLORS.warningSoft,
    '#E9C77D',
  );

  document
    .fillColor(COLORS.muted)
    .font('Helvetica')
    .fontSize(8.5)
    .text(`Dibuat ${formatDate(report.createdAt)} | Batch ${shortId(report.simulationBatchId)} | Scenario v${report.structured.scenario.version}`, MARGIN, height - 82, { width: width - MARGIN * 2 });
}

function renderExecutiveSummary(document: PDFKit.PDFDocument, report: StructuredReportResponse): void {
  addContentPage(document, 'RINGKASAN EKSEKUTIF');
  sectionHeading(document, '01', 'Apa yang perlu ditinjau lebih dahulu?');
  paragraph(document, 'Bagian ini menyaring hasil simulasi menjadi pihak yang paling terdampak, hambatan implementasi, dan tindakan review prioritas.');

  const ranked = reportReactions(report).sort((left, right) =>
    right.modeledRisk - left.modeledRisk || right.confidence - left.confidence,
  );
  const primary = ranked[0];
  if (primary) {
    const reason = primary.reasoningFactors?.[0]?.summary ?? primary.reasoning?.[0] ?? 'Alasan spesifik belum tersedia.';
    highlightCard(
      document,
      'PRIORITAS REVIEW PERTAMA',
      `${primary.stakeholderName} - ${stanceLabels[primary.stance]}`,
      reason,
      stanceColors[primary.stance],
    );
  }

  subheading(document, 'Entitas dengan risiko implementasi tertinggi');
  for (const reaction of ranked.slice(0, 5)) {
    const reason = reaction.reasoningFactors?.[0]?.summary ?? reaction.reasoning?.[0] ?? 'Alasan belum tersedia.';
    compactEntityRow(document, reaction, reason);
  }

  subheading(document, 'Indikator batch');
  const sensitivity = report.metrics.sensitivity;
  drawMetricGrid(document, [
    { value: percent(report.metrics.stateDistribution.compliant), label: 'state compliant di akhir horizon' },
    { value: `${sensitivity.totalAdditionalRuns.toLocaleString('id-ID')}`, label: 'boundary/sensitivity run' },
    { value: `${report.metrics.bottlenecks.length}`, label: 'driver bottleneck tercatat' },
    { value: `${report.limitations.length}`, label: 'batas interpretasi tercatat' },
  ]);

  const validationClaims = claimsForSection(report, 'validation-questions').slice(0, 4);
  if (validationClaims.length > 0) {
    subheading(document, 'Tindakan manusia berikutnya');
    validationClaims.forEach((claim, index) => numberedItem(document, index + 1, claim.text));
  }
}

function renderEntityResponses(document: PDFKit.PDFDocument, report: StructuredReportResponse): void {
  addContentPage(document, 'RESPONS PER ENTITAS');
  sectionHeading(document, '02', 'Mengapa setiap entitas mendukung atau keberatan?');
  paragraph(document, 'Setiap kartu menghubungkan posisi model dengan regulasi fokus, aturan baseline pembanding, hasil Monte Carlo, dan evidence. Seluruh posisi tetap memerlukan validasi manusia.');

  const reactions = reportReactions(report).sort((left, right) =>
    stanceRank(right.stance) - stanceRank(left.stance) || right.modeledRisk - left.modeledRisk,
  );
  for (const reaction of reactions) renderEntityReasonCard(document, reaction);
}

function renderCoordinationReview(document: PDFKit.PDFDocument, report: StructuredReportResponse): void {
  addContentPage(document, 'KOORDINASI DAN OVERLAP');
  sectionHeading(document, '03', 'Pasangan aturan yang perlu diperiksa bersama');
  paragraph(document, 'Daftar berikut mengelompokkan perbandingan rule-to-rule. Kemunculannya menunjukkan kebutuhan review atau harmonisasi, bukan otomatis konflik hukum.');

  const pairs = uniqueReasonPairs(reportReactions(report));
  if (pairs.length === 0) {
    emptyState(document, 'Belum ada pasangan aturan focus-baseline yang cukup kuat untuk ditampilkan. Periksa evidence gap pada bagian respons entitas.');
    return;
  }
  const grouped = new Map<string, ReasonPair[]>();
  for (const pair of pairs) {
    const key = pair.reason.patternId ?? pair.reason.category;
    grouped.set(key, [...(grouped.get(key) ?? []), pair]);
  }
  for (const [patternId, group] of grouped) {
    subheading(document, `${patternLabels[patternId] ?? humanize(patternId)} (${group.length} pasangan)`);
    for (const pair of group) renderRulePair(document, pair);
  }
}

function renderObligationsAndTimeline(document: PDFKit.PDFDocument, report: StructuredReportResponse): void {
  addContentPage(document, 'KEWAJIBAN DAN TIMELINE');
  sectionHeading(document, '04', 'Kewajiban kritis, tenggat, dan jalur implementasi');
  paragraph(document, 'Prioritas disusun dari frekuensi delayed/non-compliant tertinggi. Angka merupakan frekuensi di dalam skenario, bukan probabilitas dunia nyata.');

  const obligations = [...(report.obligationImpacts ?? [])].sort(
    (left, right) => right.delayedOrNonCompliantFrequency - left.delayedOrNonCompliantFrequency,
  );
  if (obligations.length > 0) {
    subheading(document, 'Kewajiban dengan tekanan implementasi tertinggi');
    for (const obligation of obligations.slice(0, 15)) renderObligationRow(document, obligation);
  } else {
    const claims = claimsForSection(report, 'state-timeline').slice(0, 12);
    claims.forEach((claim) => bullet(document, claim.text));
  }

  const timeline = [...(report.timeline ?? [])].sort((left, right) => left.day - right.day);
  if (timeline.length > 0) {
    subheading(document, 'Timeline skenario');
    for (const event of timeline.slice(0, 20)) {
      timelineRow(document, event.day, humanize(event.type), event.targetObligationIds.length, event.evidenceIds.length);
    }
  }
}

function renderUncertaintyAndReview(document: PDFKit.PDFDocument, report: StructuredReportResponse): void {
  addContentPage(document, 'UNCERTAINTY DAN REVIEW');
  sectionHeading(document, '05', 'Apa yang paling mengubah hasil?');
  const sensitivity = report.metrics.sensitivity;
  paragraph(document, sensitivity.disclaimer);

  if (sensitivity.performed && sensitivity.effects.length > 0) {
    subheading(document, 'Faktor sensitivity terkuat');
    for (const effect of [...sensitivity.effects].sort((left, right) => right.absoluteMagnitude - left.absoluteMagnitude).slice(0, 10)) {
      ensureSpace(document, 56);
      const y = document.y;
      document.circle(MARGIN + 6, y + 7, 4).fill(effect.direction === 'increases_risk' ? COLORS.danger : COLORS.forest);
      document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(9).text(humanize(effect.scope.key), MARGIN + 18, y, { width: contentWidth(document) - 90 });
      document.fillColor(COLORS.muted).font('Helvetica').fontSize(7.8).text(`${humanize(effect.direction)} | magnitude ${effect.absoluteMagnitude.toFixed(3)} | low ${effect.lowValue.toFixed(2)} | high ${effect.highValue.toFixed(2)}`, MARGIN + 18, y + 15, { width: contentWidth(document) - 18 });
      document.y = y + 38;
    }
  } else {
    emptyState(document, `Sensitivity tidak dijalankan: ${sensitivity.reason ?? 'alasan tidak tersedia'}.`);
  }

  const assumptionClaims = claimsForSection(report, 'scenario-assumptions').slice(0, 12);
  if (assumptionClaims.length > 0) {
    subheading(document, 'Asumsi yang wajib diperiksa');
    assumptionClaims.forEach((claim) => bullet(document, claim.text));
  }

  const validationClaims = claimsForSection(report, 'validation-questions').slice(0, 8);
  if (validationClaims.length > 0) {
    subheading(document, 'Checklist review manusia');
    validationClaims.forEach((claim, index) => numberedItem(document, index + 1, claim.text));
  }
}

function renderEvidenceRegister(document: PDFKit.PDFDocument, report: StructuredReportResponse): void {
  addContentPage(document, 'EVIDENCE REGISTER');
  sectionHeading(document, '06', 'Sumber yang mendukung analisis');
  paragraph(document, 'Evidence ditampilkan dengan judul dokumen dan anchor agar reviewer dapat kembali ke sumber. Kutipan dipotong untuk keterbacaan; passage penuh tetap tersimpan dalam proyek.');
  if (report.evidenceIndex.length === 0) {
    emptyState(document, 'Tidak ada passage evidence terindeks pada report ini. Hasil tidak boleh digunakan sebelum evidence tersedia.');
    return;
  }
  for (const [index, evidence] of report.evidenceIndex.entries()) {
    ensureSpace(document, 95);
    const anchor = [
      evidence.page ? `hal. ${evidence.page}` : null,
      evidence.section,
      evidence.paragraph ? `paragraf ${evidence.paragraph}` : null,
    ].filter(Boolean).join(' | ');
    document.fillColor(COLORS.forest).font('Helvetica-Bold').fontSize(8.8).text(`${index + 1}. ${sanitize(evidence.documentTitle)}`, MARGIN, document.y, { width: contentWidth(document) });
    document.moveDown(0.18).fillColor(COLORS.muted).font('Helvetica').fontSize(7.5).text(sanitize(anchor || 'Anchor lokasi tidak tersedia'), { width: contentWidth(document) });
    document.moveDown(0.25).fillColor(COLORS.ink).font('Helvetica-Oblique').fontSize(8).text(`"${sanitize(clamp(evidence.excerpt, 520))}"`, { width: contentWidth(document), lineGap: 1.5 });
    document.moveDown(0.5);
    rule(document);
  }
}

function renderTechnicalAppendix(document: PDFKit.PDFDocument, report: ReportResponse): void {
  addContentPage(document, 'BATASAN DAN MANIFEST');
  sectionHeading(document, '07', 'Batas interpretasi dan reproduksibilitas');
  boxedParagraph(document, 'Frekuensi simulasi bukan probabilitas dunia nyata. Laporan ini tidak memberikan nasihat hukum, prediksi kausal, atau tanggapan resmi lembaga.', COLORS.dangerSoft, '#EDB9B4');

  subheading(document, 'Batas interpretasi');
  if (report.structured.limitations.length > 0) {
    [...new Set(report.structured.limitations)].forEach((limitation) => bullet(document, limitation));
  } else {
    bullet(document, 'Tidak ada limitation tambahan yang tercatat di snapshot; reviewer tetap wajib memeriksa kelengkapan evidence dan asumsi.');
  }

  subheading(document, 'Manifest reproduksibilitas');
  const manifest = report.structured.manifest;
  keyValueTable(document, [
    ['Simulation batch', report.simulationBatchId],
    ['Scenario', `${manifest.scenarioId} v${manifest.scenarioVersion}`],
    ['Evidence snapshot', manifest.evidenceSnapshotVersion],
    ['Rule set', manifest.ruleSetVersion],
    ['Compiler', manifest.compilerVersion],
    ['Seed base', String(manifest.seedBase)],
    ['Application', manifest.applicationVersion],
    ['Dokumen beku', `${manifest.documentHashes.length} hash`],
    ['Narrative provider', report.narrativeProvider],
  ]);

  subheading(document, 'Cara membaca laporan');
  numberedItem(document, 1, 'Mulai dari Ringkasan Eksekutif untuk menentukan prioritas review.');
  numberedItem(document, 2, 'Periksa Respons per Entitas dan pasangan Aturan Fokus vs Baseline.');
  numberedItem(document, 3, 'Buka passage pada Evidence Register sebelum menyetujui interpretasi.');
}

function renderEntityReasonCard(document: PDFKit.PDFDocument, reaction: SimulationStakeholderReactionResponse): void {
  const primary = reaction.reasoningFactors?.[0];
  const reason = primary?.summary ?? reaction.reasoning?.[0] ?? 'Alasan spesifik belum tersedia.';
  const focusRule = primary?.focusRule;
  const baselineRule = primary?.baselineRule;
  const width = contentWidth(document);
  const innerWidth = width - 24;
  const ruleColumnWidth = (innerWidth - 14) / 2;

  document.font('Helvetica').fontSize(8.2);
  const reasonHeight = document.heightOfString(sanitize(reason), { width: innerWidth, lineGap: 1.5 });
  document.font('Helvetica-Bold').fontSize(7.8);
  const focusHeight = focusRule ? document.heightOfString(sanitize(focusRule), { width: ruleColumnWidth - 14, lineGap: 1.2 }) : 0;
  const baselineHeight = baselineRule ? document.heightOfString(sanitize(baselineRule), { width: ruleColumnWidth - 14, lineGap: 1.2 }) : 0;
  const rulesHeight = focusRule || baselineRule ? Math.max(54, Math.max(focusHeight, baselineHeight) + 30) : 0;
  document.font('Helvetica-Bold').fontSize(12);
  const titleHeight = document.heightOfString(sanitize(reaction.stakeholderName), { width: width - 190, lineGap: 1.2 });
  const headerHeight = Math.max(22, titleHeight);
  const height = 72 + headerHeight + reasonHeight + rulesHeight;
  ensureSpace(document, Math.min(height, 260));
  const y = document.y;

  document.roundedRect(MARGIN, y, width, height, 8).fillAndStroke(COLORS.surface, COLORS.line);
  const colors = stanceColors[reaction.stance];
  document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(12).text(sanitize(reaction.stakeholderName), MARGIN + 12, y + 12, { width: width - 190, lineGap: 1.2 });
  drawPill(document, stanceLabels[reaction.stance], MARGIN + width - 154, y + 9, colors.background, colors.foreground);
  const metricsY = y + 17 + headerHeight;
  document.fillColor(COLORS.muted).font('Helvetica').fontSize(7.6).text(`Risiko ${percent(reaction.modeledRisk)} | Kesiapan ${percent(reaction.modeledReadiness)} | Confidence ${percent(reaction.confidence)}`, MARGIN + 12, metricsY, { width: width - 24 });
  const reasonY = metricsY + 17;
  document.fillColor(COLORS.ink).font('Helvetica').fontSize(8.2).text(sanitize(reason), MARGIN + 12, reasonY, { width: innerWidth, lineGap: 1.5 });

  if (rulesHeight > 0) {
    const rulesY = reasonY + reasonHeight + 8;
    ruleBox(document, 'ATURAN BARU / FOKUS', focusRule ?? 'Belum ada aturan fokus terhubung.', MARGIN + 12, rulesY, ruleColumnWidth, rulesHeight - 8, COLORS.infoSoft, '#BBDDE5');
    ruleBox(document, 'ATURAN BASELINE PEMBANDING', baselineRule ?? 'Belum ada padanan langsung pada baseline.', MARGIN + 26 + ruleColumnWidth, rulesY, ruleColumnWidth, rulesHeight - 8, COLORS.forestSoft, COLORS.forestLine);
  }
  document.y = y + height + 10;
}

function renderRulePair(document: PDFKit.PDFDocument, pair: ReasonPair): void {
  const focus = pair.reason.focusRule ?? 'Aturan fokus belum terhubung.';
  const baseline = pair.reason.baselineRule ?? 'Aturan baseline pembanding belum terhubung.';
  const width = contentWidth(document);
  const columnWidth = (width - 14) / 2;
  document.font('Helvetica-Bold').fontSize(7.7);
  const ruleHeight = Math.max(
    document.heightOfString(sanitize(focus), { width: columnWidth - 16, lineGap: 1.2 }),
    document.heightOfString(sanitize(baseline), { width: columnWidth - 16, lineGap: 1.2 }),
  );
  document.font('Helvetica').fontSize(8);
  const summaryHeight = document.heightOfString(sanitize(pair.reason.summary), { width: width - 20, lineGap: 1.4 });
  const height = Math.max(112, 72 + ruleHeight + summaryHeight);
  ensureSpace(document, height);
  const y = document.y;
  document.roundedRect(MARGIN, y, width, height, 7).fillAndStroke(COLORS.warningSoft, '#E9C77D');
  document.fillColor(COLORS.warning).font('Helvetica-Bold').fontSize(9).text(sanitize(pair.stakeholderName), MARGIN + 10, y + 10, { width: width - 130 });
  document.fillColor(COLORS.warning).font('Helvetica').fontSize(7.5).text(`confidence ${percent(pair.reason.confidence)}`, MARGIN + width - 116, y + 11, { width: 106, align: 'right' });
  document.fillColor(COLORS.ink).font('Helvetica').fontSize(8).text(sanitize(pair.reason.summary), MARGIN + 10, y + 28, { width: width - 20, lineGap: 1.4 });
  const rulesY = y + 36 + summaryHeight;
  ruleBox(document, 'ATURAN BARU / FOKUS', focus, MARGIN + 10, rulesY, columnWidth - 3, ruleHeight + 28, COLORS.white, COLORS.line);
  ruleBox(document, 'ATURAN BASELINE', baseline, MARGIN + 17 + columnWidth, rulesY, columnWidth - 3, ruleHeight + 28, COLORS.white, COLORS.line);
  document.y = y + height + 8;
}

function renderObligationRow(document: PDFKit.PDFDocument, obligation: SimulationAssignmentResultResponse): void {
  ensureSpace(document, 60);
  const y = document.y;
  const width = contentWidth(document);
  document.roundedRect(MARGIN, y, width, 52, 6).fillAndStroke(COLORS.surface, COLORS.line);
  document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(8.5).text(sanitize(obligation.obligationAction), MARGIN + 10, y + 9, { width: width - 150, lineGap: 1.2 });
  document.fillColor(COLORS.muted).font('Helvetica').fontSize(7.3).text(sanitize(obligation.stakeholderName), MARGIN + 10, y + 32, { width: width - 160 });
  document.fillColor(obligation.delayedOrNonCompliantFrequency >= 0.5 ? COLORS.danger : COLORS.warning).font('Helvetica-Bold').fontSize(10).text(percent(obligation.delayedOrNonCompliantFrequency), MARGIN + width - 128, y + 11, { width: 118, align: 'right' });
  document.fillColor(COLORS.muted).font('Helvetica').fontSize(6.8).text(`delayed/non-compliant | P50 ${obligation.medianDaysToCompliant === null ? 'belum tercapai' : `${formatNumber(obligation.medianDaysToCompliant)} hari`}`, MARGIN + width - 190, y + 31, { width: 180, align: 'right' });
  document.y = y + 60;
}

function timelineRow(document: PDFKit.PDFDocument, day: number, type: string, obligationCount: number, evidenceCount: number): void {
  ensureSpace(document, 42);
  const y = document.y;
  document.circle(MARGIN + 16, y + 13, 12).fill(COLORS.forestSoft);
  document.fillColor(COLORS.forest).font('Helvetica-Bold').fontSize(7.5).text(`H${day}`, MARGIN + 4, y + 9, { width: 24, align: 'center' });
  document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(8.5).text(sanitize(type), MARGIN + 38, y + 4, { width: contentWidth(document) - 38 });
  document.fillColor(COLORS.muted).font('Helvetica').fontSize(7.2).text(`${obligationCount} kewajiban target | ${evidenceCount} evidence`, MARGIN + 38, y + 20, { width: contentWidth(document) - 38 });
  document.y = y + 39;
}

function compactEntityRow(document: PDFKit.PDFDocument, reaction: SimulationStakeholderReactionResponse, reason: string): void {
  ensureSpace(document, 53);
  const y = document.y;
  const colors = stanceColors[reaction.stance];
  document.roundedRect(MARGIN, y, contentWidth(document), 46, 6).fillAndStroke(COLORS.surface, COLORS.line);
  document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(8.8).text(sanitize(reaction.stakeholderName), MARGIN + 10, y + 8, { width: 190 });
  document.fillColor(COLORS.muted).font('Helvetica').fontSize(7.3).text(sanitize(clamp(reason, 180)), MARGIN + 210, y + 7, { width: contentWidth(document) - 342, lineGap: 1.2 });
  drawPill(document, stanceLabels[reaction.stance], MARGIN + contentWidth(document) - 122, y + 8, colors.background, colors.foreground);
  document.y = y + 53;
}

function highlightCard(document: PDFKit.PDFDocument, kicker: string, title: string, body: string, colors: { foreground: string; background: string }): void {
  document.font('Helvetica').fontSize(9);
  const bodyHeight = document.heightOfString(sanitize(body), { width: contentWidth(document) - 24, lineGap: 2 });
  const height = 70 + bodyHeight;
  ensureSpace(document, height);
  const y = document.y;
  document.roundedRect(MARGIN, y, contentWidth(document), height, 9).fillAndStroke(colors.background, colors.foreground);
  document.fillColor(colors.foreground).font('Helvetica-Bold').fontSize(7.2).text(kicker, MARGIN + 12, y + 12, { characterSpacing: .8 });
  document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(12).text(sanitize(title), MARGIN + 12, y + 29, { width: contentWidth(document) - 24 });
  document.fillColor(COLORS.ink).font('Helvetica').fontSize(9).text(sanitize(body), MARGIN + 12, y + 50, { width: contentWidth(document) - 24, lineGap: 2 });
  document.y = y + height + 12;
}

function addContentPage(document: PDFKit.PDFDocument, sectionLabel: string): void {
  document.addPage();
  document.rect(0, 0, document.page.width, 5).fill(COLORS.forest);
  document.fillColor(COLORS.forest).font('Helvetica-Bold').fontSize(8).text('REGUSIM', MARGIN, 28, { characterSpacing: 1 });
  document.fillColor(COLORS.muted).font('Helvetica').fontSize(7.5).text(sectionLabel, MARGIN + 74, 29, { width: contentWidth(document) - 74, align: 'right' });
  document.moveTo(MARGIN, 48).lineTo(document.page.width - MARGIN, 48).strokeColor(COLORS.line).lineWidth(.6).stroke();
  document.y = 68;
}

function sectionHeading(document: PDFKit.PDFDocument, number: string, title: string): void {
  ensureSpace(document, 66);
  const y = document.y;
  document.roundedRect(MARGIN, y, 34, 26, 6).fill(COLORS.forest);
  document.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(10).text(number, MARGIN, y + 8, { width: 34, align: 'center' });
  document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(18).text(sanitize(title), MARGIN + 46, y + 3, { width: contentWidth(document) - 46, lineGap: 2 });
  document.y = Math.max(y + 42, document.y + 9);
}

function subheading(document: PDFKit.PDFDocument, text: string): void {
  ensureSpace(document, 40);
  document.moveDown(.45);
  const y = document.y;
  document.rect(MARGIN, y + 2, 3, 16).fill(COLORS.forest);
  document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(11).text(sanitize(text), MARGIN + 12, y, { width: contentWidth(document) - 12 });
  document.moveDown(.6);
}

function label(document: PDFKit.PDFDocument, text: string): void {
  document.fillColor(COLORS.forest).font('Helvetica-Bold').fontSize(7.4).text(text, { characterSpacing: 1 });
  document.moveDown(.4);
}

function paragraph(document: PDFKit.PDFDocument, text: string): void {
  ensureSpace(document, 38);
  document.fillColor(COLORS.muted).font('Helvetica').fontSize(9).text(sanitize(text), { width: contentWidth(document), lineGap: 2 });
  document.moveDown(.65);
}

function boxedParagraph(document: PDFKit.PDFDocument, text: string, fill: string, stroke: string): void {
  document.font('Helvetica').fontSize(9);
  const height = document.heightOfString(sanitize(text), { width: contentWidth(document) - 24, lineGap: 2 }) + 24;
  ensureSpace(document, height);
  const y = document.y;
  document.roundedRect(MARGIN, y, contentWidth(document), height, 7).fillAndStroke(fill, stroke);
  document.fillColor(COLORS.ink).font('Helvetica').fontSize(9).text(sanitize(text), MARGIN + 12, y + 12, { width: contentWidth(document) - 24, lineGap: 2 });
  document.y = y + height + 9;
}

function bullet(document: PDFKit.PDFDocument, text: string): void {
  document.font('Helvetica').fontSize(8.4);
  const height = document.heightOfString(sanitize(text), { width: contentWidth(document) - 22, lineGap: 1.5 }) + 7;
  ensureSpace(document, height);
  const y = document.y;
  document.circle(MARGIN + 4, y + 6, 2.2).fill(COLORS.forest);
  document.fillColor(COLORS.ink).font('Helvetica').fontSize(8.4).text(sanitize(text), MARGIN + 14, y, { width: contentWidth(document) - 14, lineGap: 1.5 });
  document.y = Math.max(document.y + 5, y + height);
}

function numberedItem(document: PDFKit.PDFDocument, index: number, text: string): void {
  document.font('Helvetica').fontSize(8.5);
  const height = Math.max(30, document.heightOfString(sanitize(text), { width: contentWidth(document) - 38, lineGap: 1.5 }) + 8);
  ensureSpace(document, height);
  const y = document.y;
  document.circle(MARGIN + 12, y + 10, 10).fill(COLORS.forestSoft);
  document.fillColor(COLORS.forest).font('Helvetica-Bold').fontSize(8).text(String(index), MARGIN + 2, y + 7, { width: 20, align: 'center' });
  document.fillColor(COLORS.ink).font('Helvetica').fontSize(8.5).text(sanitize(text), MARGIN + 32, y + 2, { width: contentWidth(document) - 32, lineGap: 1.5 });
  document.y = y + height;
}

function emptyState(document: PDFKit.PDFDocument, text: string): void {
  boxedParagraph(document, text, COLORS.surface, COLORS.line);
}

function drawMetricGrid(document: PDFKit.PDFDocument, metrics: Array<{ value: string; label: string }>): void {
  const gap = 8;
  const width = (contentWidth(document) - gap * (metrics.length - 1)) / metrics.length;
  ensureSpace(document, 76);
  const y = document.y;
  metrics.forEach((metric, index) => {
    const x = MARGIN + index * (width + gap);
    document.roundedRect(x, y, width, 66, 7).fillAndStroke(COLORS.surface, COLORS.line);
    document.fillColor(COLORS.forest).font('Helvetica-Bold').fontSize(14).text(sanitize(metric.value), x + 9, y + 12, { width: width - 18 });
    document.fillColor(COLORS.muted).font('Helvetica').fontSize(7.2).text(sanitize(metric.label), x + 9, y + 36, { width: width - 18, lineGap: 1.2 });
  });
  document.y = y + 75;
}

function drawPill(document: PDFKit.PDFDocument, text: string, x: number, y: number, background: string, foreground: string): void {
  document.font('Helvetica-Bold').fontSize(7.2);
  const width = Math.min(180, Math.max(64, document.widthOfString(sanitize(text)) + 18));
  document.roundedRect(x, y, width, 20, 10).fill(background);
  document.fillColor(foreground).text(sanitize(text), x + 9, y + 6, { width: width - 18, align: 'center' });
}

function ruleBox(document: PDFKit.PDFDocument, title: string, body: string, x: number, y: number, width: number, height: number, fill: string, stroke: string): void {
  document.roundedRect(x, y, width, height, 5).fillAndStroke(fill, stroke);
  document.fillColor(COLORS.muted).font('Helvetica-Bold').fontSize(6.6).text(title, x + 8, y + 8, { width: width - 16, characterSpacing: .4 });
  document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(7.8).text(sanitize(body), x + 8, y + 23, { width: width - 16, lineGap: 1.2 });
}

function keyValueTable(document: PDFKit.PDFDocument, rows: Array<[string, string]>): void {
  for (const [key, value] of rows) {
    ensureSpace(document, 28);
    const y = document.y;
    document.fillColor(COLORS.muted).font('Helvetica').fontSize(7.6).text(sanitize(key), MARGIN, y + 5, { width: 120 });
    document.fillColor(COLORS.ink).font('Helvetica-Bold').fontSize(7.8).text(sanitize(value), MARGIN + 130, y + 5, { width: contentWidth(document) - 130 });
    document.moveTo(MARGIN, y + 24).lineTo(document.page.width - MARGIN, y + 24).strokeColor(COLORS.line).lineWidth(.5).stroke();
    document.y = y + 29;
  }
}

function rule(document: PDFKit.PDFDocument): void {
  document.moveTo(MARGIN, document.y).lineTo(document.page.width - MARGIN, document.y).strokeColor(COLORS.line).lineWidth(.5).stroke();
  document.moveDown(.55);
}

function addPageFooters(document: PDFKit.PDFDocument): void {
  const range = document.bufferedPageRange();
  for (let index = range.start; index < range.start + range.count; index += 1) {
    document.switchToPage(index);
    const bottomMargin = document.page.margins.bottom;
    document.page.margins.bottom = 0;
    const y = document.page.height - FOOTER_HEIGHT;
    document.moveTo(MARGIN, y - 7).lineTo(document.page.width - MARGIN, y - 7).strokeColor(COLORS.line).lineWidth(.5).stroke();
    document.fillColor(COLORS.muted).font('Helvetica').fontSize(6.8).text('ReguSim - keluaran model untuk human review, bukan nasihat hukum.', MARGIN, y, { width: contentWidth(document) - 90, lineBreak: false });
    document.text(`${index + 1} / ${range.count}`, document.page.width - MARGIN - 70, y, { width: 70, align: 'right', lineBreak: false });
    document.page.margins.bottom = bottomMargin;
  }
}

function ensureSpace(document: PDFKit.PDFDocument, height: number): void {
  const bottom = document.page.height - CONTENT_BOTTOM_GAP;
  if (document.y + height <= bottom) return;
  addContentPage(document, 'DRAFT RIA');
}

function claimsForSection(report: StructuredReportResponse, sectionId: string): ReportClaim[] {
  const section = report.sections.find(({ id }) => id === sectionId);
  if (!section) return [];
  const claims = new Map(report.claims.map((claim) => [claim.id, claim]));
  return section.claimIds.flatMap((id) => {
    const current = claims.get(id);
    return current ? [current] : [];
  });
}

function uniqueReasonPairs(reactions: SimulationStakeholderReactionResponse[]): ReasonPair[] {
  const unique = new Map<string, ReasonPair>();
  for (const reaction of reactions) {
    for (const reason of reaction.reasoningFactors ?? []) {
      if (!reason.focusRule || !reason.baselineRule || !reason.patternId) continue;
      const key = `${reaction.stakeholderId}:${reason.patternId}:${reason.focusAtomId ?? reason.focusRule}:${reason.baselineAtomId ?? reason.baselineRule}`;
      const current = unique.get(key);
      if (!current || reason.confidence > current.reason.confidence) {
        unique.set(key, { stakeholderName: reaction.stakeholderName, reason });
      }
    }
  }
  return [...unique.values()].sort((left, right) => right.reason.confidence - left.reason.confidence);
}

function reportReactions(report: StructuredReportResponse): SimulationStakeholderReactionResponse[] {
  return report.reactions.filter(({ stakeholderName }) => isLikelyEntityActorLabel(stakeholderName));
}

function contentWidth(document: PDFKit.PDFDocument): number {
  return document.page.width - MARGIN * 2;
}

function stanceRank(stance: SimulationStakeholderReactionResponse['stance']): number {
  return { resistant: 4, concerned: 3, neutral: 2, supportive: 1 }[stance];
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1).replace('.', ',')}%`;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace('.', ',');
}

function humanize(value: string): string {
  return sanitize(value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase()));
}

function sanitize(value: string): string {
  return value
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function clamp(value: string, length: number): string {
  const normalized = sanitize(value);
  return normalized.length <= length ? normalized : `${normalized.slice(0, length - 3).trimEnd()}...`;
}

function shortId(value: string): string {
  return value.length <= 14 ? value : `${value.slice(0, 12)}...`;
}

function formatDate(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return sanitize(value);
  return new Intl.DateTimeFormat('id-ID', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'Asia/Jakarta',
  }).format(new Date(timestamp));
}
