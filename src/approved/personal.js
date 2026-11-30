import { authoredChanges } from './installed-changes.js';
import { maintenancePanel } from './installed-maintenance.js';
import { projectPreparation } from './project-review.js';

export function personalPreparation(host, api, items, clients) {
  projectPreparation(host, api, items, clients);
  host.append(authoredChanges(api), maintenancePanel(api));
}
