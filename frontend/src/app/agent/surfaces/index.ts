import type { FC } from 'react';
import type { A2uiNodeViewProps } from '@/app/lib/a2ui/catalog.tsx';
import { RenteeMattressResults } from './RenteeMattressResults.tsx';
import { RenteeMattressDetail } from './RenteeMattressDetail.tsx';
import { RenteeMattressComparison } from './RenteeMattressComparison.tsx';
import { RenteeAccessoryGuide } from './RenteeAccessoryGuide.tsx';
import { RenteeShowroomGuide } from './RenteeShowroomGuide.tsx';
import { RenteeMissionStory } from './RenteeMissionStory.tsx';
export { RenteePromptSuggestions } from './RenteePromptSuggestions.tsx';

export const AGENT_SURFACE_COMPONENTS: Record<string, FC<A2uiNodeViewProps>> = {
  RenteeMattressResults,
  RenteeMattressDetail,
  RenteeMattressComparison,
  RenteeAccessoryGuide,
  RenteeShowroomGuide,
  RenteeMissionStory,
};
