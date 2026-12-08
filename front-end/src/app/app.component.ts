import { Component, OnInit, inject } from '@angular/core';
import { AppService } from './app.service';
import { NavigationHistoryService } from './services/navigation-history.service';

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.scss']
})
export class AppComponent implements OnInit {
  constructor(private appService: AppService) {
    // Eagerly instantiate so router history listeners attach at application startup.
    void inject(NavigationHistoryService);
  }

  public async ngOnInit(): Promise<void> {
    await this.appService.init();
  }
}
