import { UtilityHeader } from './UtilityHeader';

export function PageHeader({
  eyebrow = null,
  title,
  subtitle,
  badges = null,
  actions = null,
  metrics = null,
}) {
  return (
    <UtilityHeader
      eyebrow={eyebrow}
      title={title}
      subtitle={subtitle}
      badges={badges}
      actions={actions}
      metrics={metrics}
    />
  );
}
