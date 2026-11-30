import { api, Task, PomoRecord, Report } from '@/api/client';

export interface ParsedTaskItem {
  status: string;
  title: string;
  category?: string;
  minutes?: number;
}

export interface DailyPomoFacts {
  totalMin: number;
  totalSec: number;
  pomoEquivalent: number;
  sessionCount: number;
  tasks: Task[];
}

/**
 * Returns PC local date string in YYYY-MM-DD format
 */
export function getTodayLocalDateStr(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Aggregates pomos and active tasks for a specific local date (YYYY-MM-DD).
 * Shared between ReportEditor and TimerProvider so fact aggregation logic is never duplicated.
 */
export async function fetchDailyPomoFacts(date: string): Promise<DailyPomoFacts> {
  const [rawPomos, allTasks]: [PomoRecord[], Task[]] = await Promise.all([
    api.listPomos(date).catch(() => []),
    api.listTasks().catch(() => []),
  ]);

  const pomos = rawPomos.filter((p) => {
    if (!p.startedAt) return false;
    const d = new Date(p.startedAt);
    if (isNaN(d.getTime())) return p.startedAt.startsWith(date);
    return getTodayLocalDateStr(d) === date;
  });

  let secSum = 0;
  const secByTaskId = new Map<string, number>();
  for (const p of pomos) {
    const dur = p.durationSec || 0;
    secSum += dur;
    if (p.taskId && dur > 0) {
      secByTaskId.set(p.taskId, (secByTaskId.get(p.taskId) || 0) + dur);
    }
  }

  const tasks = allTasks
    .filter((t) => secByTaskId.has(t.id))
    .map((t) => ({
      ...t,
      actualFocusSec: secByTaskId.get(t.id) || 0,
    }));

  return {
    totalMin: Math.floor(secSum / 60),
    totalSec: secSum % 60,
    pomoEquivalent: secSum / 1500,
    sessionCount: pomos.length,
    tasks,
  };
}

/**
 * Creates or updates today's report with the given goals and smile score,
 * preserving any existing reflection fields (learnings, challenges, nextActions).
 */
export async function upsertMorningReport(params: {
  date: string;
  todayGoals: string;
  selfScore: number;
}): Promise<Report> {
  const roundedScore = Math.min(100, Math.max(0, Math.round(params.selfScore)));
  const [facts, existingReport] = await Promise.all([
    fetchDailyPomoFacts(params.date),
    api.getReport(params.date).catch(() => null),
  ]);

  const parsed = existingReport?.body ? parseReportBody(existingReport.body) : null;
  const learnings = existingReport?.learnings || parsed?.learnings || '';
  const challenges = existingReport?.challenges || parsed?.challenges || '';
  const nextActions = existingReport?.nextActions || parsed?.nextActions || '';

  const body = buildReportMarkdown({
    ...facts,
    selfScore: roundedScore,
    todayGoals: params.todayGoals,
    learnings,
    challenges,
    nextActions,
  });

  return api.saveReport({
    publishedDate: params.date,
    body,
    autoFacts: params.todayGoals,
    learnings,
    challenges,
    nextActions,
    selfScore: roundedScore,
  });
}

export interface ParsedReport {
  totalTimeStr: string;
  sessionCountStr: string;
  selfScore?: number;
  tasks: ParsedTaskItem[];
  noTasks: boolean;
  todayGoals: string;
  learnings: string;
  challenges: string;
  nextActions: string;
}

/**
 * Parses markdown daily report body into structured components
 */
export function parseReportBody(body: string): ParsedReport {
  // Extract total time
  const timeMatch = body.match(/(?:総集中時間|Total Focus Time)\*\*:\s*([^\n\r]+)/i);
  const totalTimeStr = timeMatch ? timeMatch[1].trim() : '0分 (0.0 pomo)';

  // Extract session count
  const sessionMatch = body.match(/(?:消化セッション|Sessions)\*\*:\s*([^\n\r]+)/i);
  const sessionCountStr = sessionMatch ? sessionMatch[1].trim() : '0 回';

  // Extract self score
  const scoreMatch = body.match(/(?:本日の達成度\s*(?:\/|\s)\s*やる気度|Motivation Score|Self-Score)\*\*:\s*(\d+)/i);
  const selfScore = scoreMatch ? Number(scoreMatch[1]) : undefined;

  // Extract tasks section
  const tasksSectionMatch = body.match(/### [^\n]*(?:完了・進行したタスク|Completed Tasks|Tasks)[\r\n]+([\s\S]*?)(?=\n## |$)/i);
  const tasksSection = tasksSectionMatch ? tasksSectionMatch[1].trim() : '';
  const noTasks =
    !tasksSection ||
    tasksSection.includes('記録されたタスク活動はありません') ||
    tasksSection.includes('No task activity recorded');
  const tasks: ParsedTaskItem[] = [];

  if (!noTasks) {
    const taskLines = tasksSection.split('\n');
    for (const line of taskLines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('-')) continue;

      // Legacy format: "- [STATUS] **Title** (Category) - X分集中"
      const detailedMatch = trimmed.match(/^- \[([^\]]*)\] \*\*(.*?)\*\*(?: \((.*?)\))?(?: - (\d+)(?:分集中|m))?/);
      if (detailedMatch) {
        tasks.push({
          status: detailedMatch[1] || 'TODO',
          title: detailedMatch[2],
          category: detailedMatch[3],
          minutes: detailedMatch[4] ? Number(detailedMatch[4]) : undefined,
        });
        continue;
      }

      // Current format: "- Title - X分集中" or "- Title - Xm"
      const timeMatchLine = trimmed.match(/^-\s+(.*?)\s+-\s+(\d+)(?:分集中|m)$/i);
      if (timeMatchLine) {
        tasks.push({
          status: 'TODO',
          title: timeMatchLine[1].replace(/\*\*/g, '').trim(),
          minutes: Number(timeMatchLine[2]),
        });
        continue;
      }

      const simpleTitle = trimmed.replace(/^-\s*/, '').replace(/\*\*/g, '').trim();
      if (
        simpleTitle &&
        !simpleTitle.includes('記録されたタスク活動はありません') &&
        !simpleTitle.includes('No task activity recorded')
      ) {
        tasks.push({ status: 'TODO', title: simpleTitle });
      }
    }
  }

  // Helper to extract clean content of a section
  const extractSection = (headingRegex: RegExp): string => {
    const match = body.match(headingRegex);
    if (!match) return '';
    let content = match[1].trim();
    // If it's just a bullet with nothing "- " or "-", treat as empty
    if (content === '-' || content === '- ' || content === '・') return '';
    return content;
  };

  const todayGoals = extractSection(/## [^\n]*(?:今日やること・目標|今日やること|Today's Goals|Today's Plan)[^\n]*[\r\n]+([\s\S]*?)(?=\n## |$)/i);
  const learnings = extractSection(/## [^\n]*(?:今日学んだこと・気づき|Learnings|Insights)[^\n]*[\r\n]+([\s\S]*?)(?=\n## |$)/i);
  const challenges = extractSection(/## [^\n]*(?:課題・反省点|Challenges|Issues)[^\n]*[\r\n]+([\s\S]*?)(?=\n## |$)/i);
  const nextActions = extractSection(/## [^\n]*(?:明日のアクション|Next Actions|Tomorrow)[^\n]*[\r\n]+([\s\S]*?)(?=\n## |$)/i);

  return {
    totalTimeStr,
    sessionCountStr,
    selfScore,
    tasks,
    noTasks: noTasks || tasks.length === 0,
    todayGoals,
    learnings,
    challenges,
    nextActions,
  };
}

/**
 * Builds the exact markdown daily report specified by user
 */
export function buildReportMarkdown(params: {
  totalMin: number;
  totalSec: number;
  pomoEquivalent: number;
  sessionCount: number;
  selfScore?: number;
  tasks: Array<{ status: string; title: string; category?: string; actualFocusSec?: number }>;
  todayGoals?: string;
  learnings: string;
  challenges: string;
  nextActions: string;
}): string {
  const { totalMin, pomoEquivalent, sessionCount, selfScore, tasks, todayGoals, learnings, challenges, nextActions } = params;

  let facts = `## **本日の集中実績** (Facts)\n`;
  facts += `- **総集中時間**: ${totalMin}分 (${pomoEquivalent.toFixed(1)} pomo)\n`;
  facts += `- **消化セッション**: ${sessionCount} 回\n`;
  if (selfScore !== undefined && selfScore !== null) {
    facts += `- **本日の達成度 / やる気度**: ${Math.round(selfScore)}点 / 100点\n`;
  }
  facts += `\n### 完了・進行したタスク\n`;

  if (tasks.length > 0) {
    for (const t of tasks) {
      const m = Math.floor((t.actualFocusSec || 0) / 60);
      facts += `- ${t.title} - ${m}分集中\n`;
    }
  } else {
    facts += `- (記録されたタスク活動はありません)\n`;
  }

  const formatSection = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return '- \n';
    return trimmed
      .split('\n')
      .map((line) => {
        const l = line.trim();
        if (!l) return '';
        if (l.startsWith('-') || l.startsWith('・') || l.startsWith('*')) return l;
        return `- ${l}`;
      })
      .filter(Boolean)
      .join('\n') + '\n';
  };

  return `${facts}
## **今日やること・目標**
${formatSection(todayGoals || '')}
## **今日学んだこと・気づき**
${formatSection(learnings)}
## **課題・反省点**
${formatSection(challenges)}
## **明日のアクション**
${formatSection(nextActions)}
`;
}
