$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$layout = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        Title="EchoRelay layout fixture" Width="740" Height="434"
        ShowActivated="False" ResizeMode="CanMinimize" WindowStartupLocation="CenterScreen">
  <Window.Resources>
    <Style TargetType="ListBox">
      <Setter Property="BorderThickness" Value="0"/>
      <Setter Property="Padding" Value="0"/>
      <Setter Property="VirtualizingStackPanel.IsVirtualizing" Value="False"/>
      <Setter Property="ScrollViewer.CanContentScroll" Value="False"/>
      <Setter Property="ScrollViewer.VerticalScrollBarVisibility" Value="Disabled"/>
      <Setter Property="ScrollViewer.HorizontalScrollBarVisibility" Value="Disabled"/>
    </Style>
    <Style TargetType="ListBoxItem">
      <Setter Property="BorderThickness" Value="0"/>
      <Setter Property="Padding" Value="0"/>
      <Setter Property="HorizontalContentAlignment" Value="Stretch"/>
      <Setter Property="VerticalContentAlignment" Value="Stretch"/>
    </Style>
  </Window.Resources>
  <Canvas>
    <ListBox Canvas.Left="6" Canvas.Top="42" Width="266" Height="200">
      <ListBoxItem Width="260" Height="64" IsSelected="True">
        <Canvas>
          <TextBlock Canvas.Left="56" Canvas.Top="5" Width="84" Text="Alpha"/>
          <TextBlock Canvas.Left="148" Canvas.Top="5" Width="60" Text="North"/>
          <TextBlock Canvas.Left="56" Canvas.Top="36" Width="16" Text="1"/>
        </Canvas>
      </ListBoxItem>
      <ListBoxItem Width="260" Height="64">
        <Canvas>
          <TextBlock Canvas.Left="56" Canvas.Top="5" Width="84" Text="Beta"/>
          <TextBlock Canvas.Left="148" Canvas.Top="5" Width="60" Text="East"/>
          <TextBlock Canvas.Left="220" Canvas.Top="5" Width="18" Text="2"/>
          <TextBlock Canvas.Left="56" Canvas.Top="36" Width="16" Text="1"/>
        </Canvas>
      </ListBoxItem>
      <ListBoxItem Width="260" Height="64">
        <Canvas>
          <TextBlock Canvas.Left="56" Canvas.Top="5" Width="84" Text="Gamma"/>
          <TextBlock Canvas.Left="148" Canvas.Top="5" Width="60" Text="West"/>
          <TextBlock Canvas.Left="56" Canvas.Top="36" Width="92" Text="Preview"/>
          <Button Canvas.Left="36" Canvas.Top="8" Width="8" Height="8" Background="Red"
                  BorderThickness="0" Padding="0" Focusable="False"/>
        </Canvas>
      </ListBoxItem>
    </ListBox>
    <TextBlock Canvas.Left="290" Canvas.Top="4" Width="110" Height="19" Text="Alpha"/>
    <ListBox Canvas.Left="280" Canvas.Top="42" Width="420" Height="200">
      <ListBoxItem Width="410" Height="78" AutomationProperties.PositionInSet="1" AutomationProperties.SizeOfSet="2">
        <Canvas><TextBlock Canvas.Left="15" Canvas.Top="20" Width="125" Text="Incoming"/></Canvas>
      </ListBoxItem>
      <ListBoxItem Width="410" Height="78" AutomationProperties.PositionInSet="2" AutomationProperties.SizeOfSet="2">
        <Canvas><TextBlock Canvas.Left="280" Canvas.Top="20" Width="125" Text="Outgoing"/></Canvas>
      </ListBoxItem>
    </ListBox>
    <TextBox Canvas.Left="280" Canvas.Top="264" Width="420" Height="55" Text="Fixture draft"/>
    <Button Name="MinimizeFixture" Canvas.Left="280" Canvas.Top="340" Width="145" Height="28"
            AutomationProperties.Name="Minimize fixture" Content="Minimize fixture" Focusable="False"/>
  </Canvas>
</Window>
'@
$window = [Windows.Markup.XamlReader]::Parse($layout)
$window.FindName('MinimizeFixture').Add_Click({ $window.WindowState = 'Minimized' })
$window.Add_Closed({ $window.Dispatcher.InvokeShutdown() })
# Backstop for a terminated test host. The Rust owner also enforces its own deadline.
$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromSeconds(25)
$timer.Add_Tick({ $timer.Stop(); $window.Close() })
$timer.Start()
$window.Show()
$window.UpdateLayout()
$handle = [Windows.Interop.WindowInteropHelper]::new($window).Handle
[Console]::Out.WriteLine(('{0} {1}' -f $PID, $handle.ToInt64()))
[Console]::Out.Flush()
[Windows.Threading.Dispatcher]::Run()
