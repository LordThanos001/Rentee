import type { ComponentContract } from '../../vendor/agentplace-a2ui/contract-schema.ts';
import { PROPERTY_RESULTS } from './mattress-results.ts';
import { PROPERTY_DETAIL } from './mattress-detail.ts';
import { PROPERTY_COMPARISON } from './mattress-comparison.ts';
import { AFFORDABILITY_ILLUSTRATION } from './accessory-guide.ts';
import { BUYING_GUIDE } from './showroom-guide.ts';
import { MISSION_STORY } from './mission-story.ts';
export const AGENT_SURFACE_CONTRACTS:Record<string,ComponentContract>={[PROPERTY_RESULTS.component]:PROPERTY_RESULTS,[PROPERTY_DETAIL.component]:PROPERTY_DETAIL,[PROPERTY_COMPARISON.component]:PROPERTY_COMPARISON,[AFFORDABILITY_ILLUSTRATION.component]:AFFORDABILITY_ILLUSTRATION,[BUYING_GUIDE.component]:BUYING_GUIDE,[MISSION_STORY.component]:MISSION_STORY};
