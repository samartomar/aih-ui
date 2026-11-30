import { hint, section } from './dom.js';
import { maintenancePanel } from './installed-maintenance.js';
import { projectPreparation } from './project-review.js';

export function enterprisePreparation(host, api, items, clients) {
  if (!api.published?.source?.commitSha) {
    host.append(section('Apply organization setup', hint('Read the managed organization policy to prepare project changes.')));
    return;
  }
  projectPreparation(host, api, items, clients, true);
  host.append(maintenancePanel(api));
}
