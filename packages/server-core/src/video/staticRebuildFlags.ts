export function computeStaticRebuildFlags(args: {
  canEditIdentity: boolean;
  allowSubmitterChange: boolean;
  displayNameChanged: boolean;
  iconChanged: boolean;
  titleChanged?: boolean;
  youtubeChanged?: boolean;
  partChanged?: boolean;
  canEditPrimaryEvent: boolean;
  hasEventIdsField: boolean;
  memberAggregationChanged?: boolean;
}): {
  identityChanged: boolean;
  eventMembershipChanged: boolean;
  eventProjectionChanged: boolean;
  creatorAggregationChanged: boolean;
  randomPoolCardChanged: boolean;
} {
  const identityChanged =
    args.canEditIdentity &&
    (args.displayNameChanged || args.iconChanged || args.allowSubmitterChange);
  const eventMembershipChanged =
    args.canEditPrimaryEvent && args.hasEventIdsField;
  const creatorAggregationChanged = Boolean(args.memberAggregationChanged);
  const eventProjectionChanged =
    Boolean(args.titleChanged) ||
    Boolean(args.youtubeChanged) ||
    Boolean(args.partChanged) ||
    identityChanged ||
    eventMembershipChanged;

  return {
    identityChanged,
    eventMembershipChanged,
    eventProjectionChanged,
    creatorAggregationChanged,
    randomPoolCardChanged: eventProjectionChanged,
  };
}
