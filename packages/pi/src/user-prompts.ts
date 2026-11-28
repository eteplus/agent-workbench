import {
  assertCondition,
  type DecisionStatus,
  type UserPromptPort,
} from '@agent-workbench/workflow';

export const DECISION_CUSTOM_OPTION = '其他（自由输入）';

export type DecisionOutcome = {
  status: DecisionStatus;
  answer?: string;
  answerKind?: 'option' | 'custom';
};

export async function promptForDecision(params: {
  dialog: UserPromptPort;
  id: string;
  question: string;
  recommendation?: string;
  options?: string[];
  recommendedOption?: string;
}): Promise<DecisionOutcome> {
  if (!params.dialog.hasUI) {
    return { status: 'proposed' };
  }
  const { ui } = params.dialog;
  const title = `方案决定：${params.id}`;
  const body = `问题：${params.question}${params.recommendation?.trim() ? `\n建议：${params.recommendation.trim()}` : ''}`;

  if (params.options && params.options.length > 0) {
    assertCondition(
      typeof ui.select === 'function' && typeof ui.input === 'function',
      'decision_ui_incomplete',
    );
    const displayToRaw = new Map<string, string>();
    const display: string[] = [];
    if (params.recommendedOption) {
      displayToRaw.set(`${params.recommendedOption}（推荐）`, params.recommendedOption);
      display.push(`${params.recommendedOption}（推荐）`);
    }
    for (const option of params.options) {
      if (option === params.recommendedOption) {
        continue;
      }
      displayToRaw.set(option, option);
      display.push(option);
    }
    display.push(DECISION_CUSTOM_OPTION);

    const picked = await ui.select(`${title}\n${body}`, display);
    if (picked === undefined) {
      return { status: 'proposed' };
    }
    if (picked === DECISION_CUSTOM_OPTION) {
      const custom = (await ui.input('请说明期望的方案'))?.trim();
      if (custom) {
        return { status: 'answered', answer: custom, answerKind: 'custom' };
      }
      return { status: 'rejected', answer: '（选择了"其他"但未说明）' };
    }
    return {
      status: 'answered',
      answer: displayToRaw.get(picked) ?? picked,
      answerKind: 'option',
    };
  }

  const confirmed = await ui.confirm(title, body);
  if (confirmed) {
    return { status: 'confirmed' };
  }
  assertCondition(typeof ui.input === 'function', 'decision_ui_incomplete');
  const reason = (await ui.input('请说明否决原因或期望的方案'))?.trim();
  return { status: 'rejected', answer: reason || '（否决，未说明原因）' };
}
