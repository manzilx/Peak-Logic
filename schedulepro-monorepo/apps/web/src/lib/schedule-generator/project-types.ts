/**
 * Project type definitions and scope packages for AI schedule generation.
 */

export interface ScopePackageOption {
  id: string;
  name: string;
  defaultIncluded: boolean;
  canBeCustomerScope: boolean;
}

export interface ProjectTypeDefinition {
  id: string;
  name: string;
  description: string;
  defaultDurationMonths: number;
  scopePackages: ScopePackageOption[];
}

export const PROJECT_TYPES: ProjectTypeDefinition[] = [
  {
    id: "coal_thermal",
    name: "Coal / Thermal Power Plant",
    description: "Supercritical/subcritical coal-fired steam power plant (2x660MW typical)",
    defaultDurationMonths: 48,
    scopePackages: [
      { id: "boiler", name: "Boiler Island", defaultIncluded: true, canBeCustomerScope: false },
      { id: "tg", name: "Turbine Generator (TG) Island", defaultIncluded: true, canBeCustomerScope: false },
      { id: "auxiliaries", name: "Auxiliaries (BOP)", defaultIncluded: true, canBeCustomerScope: false },
      { id: "civil", name: "Civil & Structural Works", defaultIncluded: true, canBeCustomerScope: true },
      { id: "electrical", name: "Electrical Systems", defaultIncluded: true, canBeCustomerScope: false },
      { id: "cni", name: "C&I / Controls", defaultIncluded: true, canBeCustomerScope: false },
      { id: "coal_handling", name: "Coal Handling Plant (CHP)", defaultIncluded: true, canBeCustomerScope: true },
      { id: "ash_handling", name: "Ash Handling Plant (AHP)", defaultIncluded: true, canBeCustomerScope: true },
      { id: "water_treatment", name: "Water Treatment Plant (WTP)", defaultIncluded: true, canBeCustomerScope: true },
      { id: "chimney", name: "Chimney / Stack", defaultIncluded: true, canBeCustomerScope: true },
      { id: "cooling_tower", name: "Cooling Tower", defaultIncluded: true, canBeCustomerScope: true },
      { id: "switchyard", name: "Switchyard & Transmission", defaultIncluded: true, canBeCustomerScope: true },
      { id: "fgd", name: "Flue Gas Desulphurization (FGD)", defaultIncluded: false, canBeCustomerScope: false },
    ],
  },
  {
    id: "fgd",
    name: "Flue Gas Desulphurization (FGD)",
    description: "Full EPC for FGD system — wet limestone, spray dryer, or DSI",
    defaultDurationMonths: 30,
    scopePackages: [
      { id: "engineering", name: "Engineering & Design", defaultIncluded: true, canBeCustomerScope: false },
      { id: "procurement", name: "Procurement & Manufacturing", defaultIncluded: true, canBeCustomerScope: false },
      { id: "civil", name: "Civil & Structural Works", defaultIncluded: true, canBeCustomerScope: true },
      { id: "absorber", name: "Absorber Tower", defaultIncluded: true, canBeCustomerScope: false },
      { id: "reagent_prep", name: "Reagent Preparation System", defaultIncluded: true, canBeCustomerScope: false },
      { id: "gypsum", name: "Gypsum Dewatering", defaultIncluded: true, canBeCustomerScope: false },
      { id: "ductwork", name: "Ductwork & Dampers", defaultIncluded: true, canBeCustomerScope: false },
      { id: "electrical", name: "Electrical & Controls", defaultIncluded: true, canBeCustomerScope: false },
      { id: "commissioning", name: "Commissioning & Performance Test", defaultIncluded: true, canBeCustomerScope: false },
    ],
  },
  {
    id: "hydro",
    name: "Hydroelectric Power Plant",
    description: "Run-of-river or storage hydro — equipment supply, erection & commissioning",
    defaultDurationMonths: 36,
    scopePackages: [
      { id: "engineering", name: "Engineering & Design", defaultIncluded: true, canBeCustomerScope: false },
      { id: "procurement", name: "Equipment Procurement", defaultIncluded: true, canBeCustomerScope: false },
      { id: "turbine", name: "Turbine & Generator Supply", defaultIncluded: true, canBeCustomerScope: false },
      { id: "civil", name: "Civil Works (Powerhouse, Dam)", defaultIncluded: true, canBeCustomerScope: true },
      { id: "penstock", name: "Penstock & Water Conductor", defaultIncluded: true, canBeCustomerScope: true },
      { id: "erection", name: "Mechanical Erection", defaultIncluded: true, canBeCustomerScope: false },
      { id: "electrical", name: "Electrical Systems", defaultIncluded: true, canBeCustomerScope: false },
      { id: "gates_valves", name: "Gates & Valves", defaultIncluded: true, canBeCustomerScope: false },
      { id: "commissioning", name: "Commissioning & Performance Test", defaultIncluded: true, canBeCustomerScope: false },
      { id: "services", name: "Site Services & Supervision", defaultIncluded: true, canBeCustomerScope: false },
    ],
  },
  {
    id: "solar",
    name: "Solar PV Power Plant",
    description: "Utility-scale solar photovoltaic plant (50-500 MW)",
    defaultDurationMonths: 18,
    scopePackages: [
      { id: "engineering", name: "Engineering & Design", defaultIncluded: true, canBeCustomerScope: false },
      { id: "modules", name: "PV Module Procurement", defaultIncluded: true, canBeCustomerScope: false },
      { id: "inverters", name: "Inverters & Transformers", defaultIncluded: true, canBeCustomerScope: false },
      { id: "mounting", name: "Mounting Structures & Trackers", defaultIncluded: true, canBeCustomerScope: false },
      { id: "civil", name: "Civil & Foundation Works", defaultIncluded: true, canBeCustomerScope: true },
      { id: "electrical", name: "Electrical BOS", defaultIncluded: true, canBeCustomerScope: false },
      { id: "substation", name: "Substation & Grid Connection", defaultIncluded: true, canBeCustomerScope: true },
      { id: "commissioning", name: "Commissioning & COD", defaultIncluded: true, canBeCustomerScope: false },
    ],
  },
  {
    id: "wind",
    name: "Wind Power Plant (Onshore)",
    description: "Onshore wind farm — turbine supply, erection & commissioning",
    defaultDurationMonths: 24,
    scopePackages: [
      { id: "engineering", name: "Engineering & Micrositing", defaultIncluded: true, canBeCustomerScope: false },
      { id: "turbine_supply", name: "Wind Turbine Generator Supply", defaultIncluded: true, canBeCustomerScope: false },
      { id: "foundations", name: "Foundations & Civil", defaultIncluded: true, canBeCustomerScope: true },
      { id: "erection", name: "Turbine Erection", defaultIncluded: true, canBeCustomerScope: false },
      { id: "electrical", name: "Electrical & Cabling", defaultIncluded: true, canBeCustomerScope: false },
      { id: "substation", name: "Substation & Grid Connection", defaultIncluded: true, canBeCustomerScope: true },
      { id: "roads", name: "Access Roads & Hardstands", defaultIncluded: true, canBeCustomerScope: true },
      { id: "commissioning", name: "Commissioning & COD", defaultIncluded: true, canBeCustomerScope: false },
    ],
  },
  {
    id: "oil_gas",
    name: "Oil & Gas Processing Facility",
    description: "Onshore oil/gas processing, compression, or LNG facility",
    defaultDurationMonths: 36,
    scopePackages: [
      { id: "feed", name: "FEED / Detailed Engineering", defaultIncluded: true, canBeCustomerScope: false },
      { id: "procurement", name: "Major Equipment Procurement", defaultIncluded: true, canBeCustomerScope: false },
      { id: "process", name: "Process Units", defaultIncluded: true, canBeCustomerScope: false },
      { id: "piping", name: "Piping & Mechanical", defaultIncluded: true, canBeCustomerScope: false },
      { id: "civil", name: "Civil & Structural", defaultIncluded: true, canBeCustomerScope: true },
      { id: "electrical", name: "Electrical & Instrumentation", defaultIncluded: true, canBeCustomerScope: false },
      { id: "utilities", name: "Utilities & Offsites", defaultIncluded: true, canBeCustomerScope: true },
      { id: "commissioning", name: "Pre-Commissioning & Commissioning", defaultIncluded: true, canBeCustomerScope: false },
    ],
  },
  {
    id: "services_only",
    name: "Services / Supervision Only",
    description: "Advisory, supervision, or site services contract (no equipment supply)",
    defaultDurationMonths: 24,
    scopePackages: [
      { id: "mobilization", name: "Mobilization & Site Setup", defaultIncluded: true, canBeCustomerScope: false },
      { id: "supervision", name: "Construction Supervision", defaultIncluded: true, canBeCustomerScope: false },
      { id: "quality", name: "Quality Assurance & Inspection", defaultIncluded: true, canBeCustomerScope: false },
      { id: "commissioning_support", name: "Commissioning Support", defaultIncluded: true, canBeCustomerScope: false },
      { id: "training", name: "Training & Knowledge Transfer", defaultIncluded: true, canBeCustomerScope: false },
      { id: "demobilization", name: "Demobilization & Closeout", defaultIncluded: true, canBeCustomerScope: false },
    ],
  },
  {
    id: "ep_only",
    name: "Engineering & Procurement Only",
    description: "EP contract — no construction, equipment supply and design only",
    defaultDurationMonths: 18,
    scopePackages: [
      { id: "concept", name: "Concept & Basic Design", defaultIncluded: true, canBeCustomerScope: false },
      { id: "detailed_eng", name: "Detailed Engineering", defaultIncluded: true, canBeCustomerScope: false },
      { id: "procurement", name: "Procurement & Vendor Management", defaultIncluded: true, canBeCustomerScope: false },
      { id: "manufacturing", name: "Manufacturing & Inspection", defaultIncluded: true, canBeCustomerScope: false },
      { id: "logistics", name: "Logistics & Shipping", defaultIncluded: true, canBeCustomerScope: false },
      { id: "documentation", name: "Documentation & Handover", defaultIncluded: true, canBeCustomerScope: false },
    ],
  },
];
