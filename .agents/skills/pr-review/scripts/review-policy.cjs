'use strict';

const IMPACTS = new Set([
  'security', 'permissions', 'payments', 'data_loss', 'migration', 'release', 'review_rules',
]);

function planReview(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)
      || Object.keys(policy).some(key => !['scope', 'impacts', 'rollback', 'deep', 'large'].includes(key))) {
    throw new Error('code_review requires scope, impacts, rollback and optional deep, large');
  }
  const { scope, impacts, rollback, deep = false, large = false } = policy;
  if (!['isolated', 'shared', 'unknown'].includes(scope)) {
    throw new Error('code_review.scope must be isolated, shared or unknown');
  }
  if (!Array.isArray(impacts) || new Set(impacts).size !== impacts.length
      || !impacts.every(impact => IMPACTS.has(impact))) {
    throw new Error(`code_review.impacts must contain distinct values from: ${[...IMPACTS].join(', ')}`);
  }
  if (!['easy', 'hard', 'unknown'].includes(rollback)) {
    throw new Error('code_review.rollback must be easy, hard or unknown');
  }
  if (typeof deep !== 'boolean') throw new Error('code_review.deep must be a boolean');
  if (typeof large !== 'boolean') throw new Error('code_review.large must be a boolean');

  let risk = 'low';
  if (impacts.length || rollback === 'hard') risk = 'high';
  else if (scope !== 'isolated' || rollback === 'unknown') risk = 'medium';

  const reasons = [`scope:${scope}`, `rollback:${rollback}`, ...impacts.map(impact => `impact:${impact}`)];
  const reviewers = ['correctness'];
  if (deep) reasons.push('deep_requested');
  if (large) reasons.push('large_project');
  if (deep || risk === 'high') {
    const security = impacts.includes('security') || impacts.includes('permissions');
    reviewers.push(security ? 'security' : 'impact');
  }
  return { risk, reviewers, human_required: risk === 'high',
    fresh_final_required: large || risk === 'high', reasons };
}

module.exports = { planReview };
