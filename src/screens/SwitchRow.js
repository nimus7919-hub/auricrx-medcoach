import { Pressable, Switch } from "react-native";
import DynamicText from "./../components/DynamicText";

import { styles } from "./appStyles";

// Resolve render-local values when invoked, preserving the original closure and component lifetime.
// The whole row (label included) toggles the switch, so tapping "English" selects English.
export default function createSwitchRow(getScope) {
  return ({ label, value, onValueChange, testID }) => {
    const {  } = getScope();
    const toggle = () => onValueChange?.(!value);
    return (<Pressable
      style={[styles.rowBetween, { minHeight: 48 }]}
      onPress={toggle}
      accessibilityRole="switch"
      accessibilityLabel={typeof label === 'string' ? label : undefined}
      accessibilityState={{ checked: !!value }}
      testID={testID}
    >
      <DynamicText type="card" style={{ fontFamily: 'Inter_400Regular' }}>{label}</DynamicText>
      <Switch value={value} onValueChange={onValueChange} importantForAccessibility="no-hide-descendants" />
    </Pressable>
  );
  };
}
