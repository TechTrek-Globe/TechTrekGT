import React from 'react';
import { LISTING_SECTIONS } from '../../utils/listingSections';
import { ListingSectionCard } from './ListingSectionCard';

/**
 * ListingSectionBoard - Shared orchestrator rendering the 8 Listing sections via
 * ListingSectionCard in both EditTabListing ('listing' mode) and SyncDiffModal ('reconcile' mode).
 */
export function ListingSectionBoard({
  sections = LISTING_SECTIONS,
  openSections = new Set(),
  onToggleSection,
  renderSectionProps,
  mode = 'listing',
  className = ''
}) {
  const isOpenKey = (key) => {
    if (openSections instanceof Set) return openSections.has(key);
    if (Array.isArray(openSections)) return openSections.includes(key);
    return Boolean(openSections?.[key]);
  };

  return (
    <div
      data-testid={mode === 'reconcile' ? 'reconcile-section-board' : 'listing-section-board'}
      className={`space-y-[var(--section-gap)] ${className}`}
    >
      {sections.map(section => {
        const cfg = typeof renderSectionProps === 'function' ? renderSectionProps(section) : {};
        if (!cfg || cfg.hidden) return null;
        return (
          <ListingSectionCard
            key={section.key}
            section={section}
            status={cfg.status}
            summaryText={cfg.summaryText}
            isOpen={cfg.forceOpen ? true : isOpenKey(section.key)}
            onToggle={() => onToggleSection?.(section.key)}
            fixAnchor={cfg.fixAnchor}
            outpostContent={cfg.outpostContent}
            ebayContent={cfg.ebayContent}
            finalContent={cfg.finalContent}
            onUseOutpost={cfg.onUseOutpost}
            onUseEbay={cfg.onUseEbay}
            onPullSection={cfg.onPullSection}
            onPushSection={cfg.onPushSection}
            useEbayDisabled={cfg.useEbayDisabled}
            pullDisabled={cfg.pullDisabled}
            pushDisabled={cfg.pushDisabled}
            pullBusy={cfg.pullBusy}
            pushBusy={cfg.pushBusy}
            showPullAction={cfg.showPullAction}
            showPushAction={cfg.showPushAction}
            notice={cfg.notice}
            className={cfg.className}
          >
            {cfg.children}
          </ListingSectionCard>
        );
      })}
    </div>
  );
}
